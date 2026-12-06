import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { platform } from "../platform";
import { formatMsg, LOCALES, pickLocale, type Locale } from "../shared/i18n";
import { E, type MsgCode } from "../shared/messages";
import { escape, forgetUpstream, forward, isUpgrade, upgrade, upstreamAuthority, wsHandlers, type SocketData } from "./gateway";
import { ALERT, EYE, EYE_OFF, gatePage, type GateKind } from "./gatepage";
import { getApp, HOME_DIR } from "./registry";

/**
 * Protected share (layer 1): every tunnel points at this proxy instead of the
 * app's port. The proxy checks access first and only then forwards to the app,
 * WebSocket (HMR) included.
 *
 * - Private link: `https://…/?k=<token>`. A valid token sets an HttpOnly cookie
 *   and redirects to the same URL without `k`, so the token does not stay in the
 *   address bar, history or Referer.
 * - Optional password, asked on Palka's own form (not Basic auth, which clashes
 *   with apps that use the Authorization header themselves).
 * - Every response carries `X-Robots-Tag: noindex, nofollow` and
 *   `Referrer-Policy: no-referrer`.
 * - Each share ends after its duration (default 7 days). Extending keeps the link.
 *
 * cloudflared sends `Host: <app-id>.share.localhost`, which is how the proxy knows
 * which app a request is for. Apps then get `Host: localhost:<port>`, as before.
 */

export const SHARE_PORT = Number(process.env.PALKA_SHARE_PORT) || (Number(process.env.PALKA_PORT) || 7777) + 2;
export const shareHostHeader = (id: string) => `${id}.share.localhost`;

export type Duration = "24h" | "7d" | "none";
const DURATION_MS: Record<Duration, number | null> = { "24h": 24 * 3600_000, "7d": 7 * 24 * 3600_000, none: null };
const DEFAULT_DURATION: Duration = "7d";

interface Access {
  /** Off means anyone with the address gets in (still noindex, still expiring). */
  protected: boolean;
  /** Random 128-bit token in the private link. Revoking replaces it. */
  token: string;
  /** Bun.password hash, when a password is set. */
  password?: string;
  duration: Duration;
  /** Language of the gate pages visitors see. Unset: the language the share was turned on in. */
  lang?: Locale;
  /**
   * Name on the password page ("Shared by …"). Unset: the first word of the
   * macOS account's full name. "": no name shown.
   */
  sender?: string;
  /**
   * Cookie proofs of tokens revoked earlier (newest last, a few kept), so an old
   * link or an old browser session gets "revoked" instead of "private".
   */
  revoked?: string[];
}

interface Store {
  /** Signs the access cookies. Never leaves this machine. */
  key: string;
  apps: Record<string, Access>;
}

const FILE = join(HOME_DIR, "shares.json");
const COOKIE_TOKEN = "__Host-palka-k";
const COOKIE_PASSWORD = "__Host-palka-p";
const REVOKED_KEPT = 20;
const COOKIE_MAX_AGE = 30 * 24 * 3600;
const PREFIX = "/__palka/";
const SECURITY_HEADERS = { "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };

/** Shares that are on right now → when they end (null: no end). */
const live = new Map<string, number | null>();
/**
 * Why a share is no longer live, for the page its address still shows: the
 * named tunnel keeps routing a host with a DNS record after the share ends, so
 * a visitor gets "closed", "ended" or "offline" from Palka instead of a bare
 * Cloudflare error. Kept in memory; after a restart every ended share reads "closed".
 */
export type EndReason = "closed" | "expired" | "stopped";
const ended = new Map<string, EndReason>();
let listening = false;

const newToken = () => randomBytes(16).toString("base64url");

function load(): Store {
  try {
    const data = JSON.parse(readFileSync(FILE, "utf8"));
    if (typeof data.key === "string" && data.apps) return data;
  } catch {}
  return { key: randomBytes(32).toString("base64url"), apps: {} };
}

function save(store: Store) {
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(FILE, JSON.stringify(store, null, 2), { mode: 0o600 });
  chmodSync(FILE, 0o600);
}

/** The app's access settings, created (protected, new token) on first use. */
function ensure(id: string): Access {
  const store = load();
  let access = store.apps[id];
  if (!access) {
    access = { protected: true, token: newToken(), duration: DEFAULT_DURATION };
    store.apps[id] = access;
    save(store);
  }
  return access;
}

export interface AccessView {
  protected: boolean;
  hasPassword: boolean;
  duration: Duration;
  /** Only while the share is on. */
  expiresAt: number | null;
  /** Only while the share is on and protected. */
  token: string | null;
  /** null: not chosen yet, the dashboard shows its own language. */
  lang: Locale | null;
  /** null: the macOS account name (`accountName`); "": hidden; else the sender's own text. */
  sender: string | null;
  accountName: string | null;
}

export function view(id: string): AccessView {
  const access = load().apps[id];
  const on = live.has(id);
  return {
    protected: access?.protected ?? true,
    hasPassword: Boolean(access?.password),
    duration: access?.duration ?? DEFAULT_DURATION,
    expiresAt: on ? (live.get(id) ?? null) : null,
    token: on && access?.protected ? access.token : null,
    lang: access?.lang ?? null,
    sender: access?.sender ?? null,
    accountName: accountName(),
  };
}

/** The address to hand out: with `?k=` while the share is protected. */
export function link(id: string, url: string | undefined): string | undefined {
  const token = view(id).token;
  return url && token ? `${url}/?k=${token}` : url;
}

const until = (duration: Duration) => {
  const ms = DURATION_MS[duration];
  return ms === null ? null : Date.now() + ms;
};

export function listeningOrThrow() {
  if (!listening) throw E("share.proxyDown", { port: SHARE_PORT });
}

/** A share went on: its clock starts now. `lang` (the dashboard's) fills in a gate language never chosen. */
export function start(id: string, lang?: Locale) {
  const access = ensure(id);
  if (!access.lang && lang && LOCALES.includes(lang)) {
    const store = load();
    store.apps[id]!.lang = lang;
    save(store);
  }
  live.set(id, until(access.duration));
  ended.delete(id);
}

export function stop(id: string, reason: EndReason = "closed") {
  if (live.delete(id)) ended.set(id, reason);
}

/** Shares whose time is up; the caller turns them off. */
export function expired(): string[] {
  const now = Date.now();
  return [...live].filter(([, end]) => end !== null && end <= now).map(([id]) => id);
}

export interface AccessPatch {
  protected?: boolean;
  /** "" removes the password. */
  password?: string;
  /** Also restarts the clock of a live share from now, keeping its link. */
  duration?: Duration;
  /** New token: the old link stops working at once. */
  revoke?: boolean;
  lang?: Locale;
  /** null goes back to the macOS account name, "" hides the name. */
  sender?: string | null;
}

/** At most this many characters of sender name, e.g. "Tim Addon Sejoli Pro". */
const SENDER_MAX = 60;

export async function update(id: string, patch: AccessPatch): Promise<AccessView> {
  if (patch.duration !== undefined && !(patch.duration in DURATION_MS)) throw E("share.duration");
  if (patch.password && patch.password.length < 4) throw E("share.password");
  if (patch.lang !== undefined && !LOCALES.includes(patch.lang)) throw E("share.lang");
  const hash = patch.password ? await Bun.password.hash(patch.password) : undefined;
  ensure(id);
  const store = load();
  const access = store.apps[id]!;
  if (patch.protected !== undefined) access.protected = patch.protected;
  if (patch.password !== undefined) access.password = hash;
  if (patch.lang !== undefined) access.lang = patch.lang;
  if (patch.sender !== undefined) {
    if (patch.sender === null) delete access.sender;
    else access.sender = patch.sender.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, SENDER_MAX);
  }
  if (patch.revoke) {
    access.revoked = [...(access.revoked ?? []), sign(store.key, "k", id, access.token)].slice(-REVOKED_KEPT);
    access.token = newToken();
  }
  if (patch.duration !== undefined) {
    access.duration = patch.duration;
    if (live.has(id)) live.set(id, until(patch.duration));
  }
  save(store);
  return view(id);
}

/** A removed app leaves no token behind. */
export function forget(id: string) {
  live.delete(id);
  ended.delete(id);
  const store = load();
  if (!store.apps[id]) return;
  delete store.apps[id];
  save(store);
}

/* ───────── proxy ───────── */

/** Proof in a cookie: bound to the app, the current token and (for the password) its hash. */
const sign = (key: string, ...parts: string[]) => createHmac("sha256", key).update(parts.join("\0")).digest("base64url");

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookies(req: Request): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) out.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return out;
}

/** The Cookie header without Palka's own cookies: the app never sees them. */
function appCookies(req: Request): string | null {
  const kept = (req.headers.get("cookie") ?? "")
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("__Host-palka-"));
  return kept.length ? kept.join("; ") : null;
}

const setCookie = (name: string, value: string, maxAge = COOKIE_MAX_AGE) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

/** Only a path on this same site, never `//other.host` or a full URL. */
const safeNext = (next: string | null) => (next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/");

function secured(res: Response): Response {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  return res;
}

/* ───────── gate pages ───────── */

/** The Mac's language: the fallback while the project has no gate language yet. */
const SYSTEM_LOCALE = pickLocale(Intl.DateTimeFormat().resolvedOptions().locale);

/** First word of the macOS account's full name: the default sender name. */
let accountCache: string | null | undefined;
function accountName(): string | null {
  if (accountCache !== undefined) return accountCache;
  accountCache = platform.desktop.accountName();
  return accountCache;
}

/** The name on the password page, shown only to visitors holding a valid link. */
function sender(id: string): string | null {
  const own = load().apps[id]?.sender;
  return own === undefined ? accountName() : own || null;
}

/** What every gate page needs to know about the request it answers. */
interface Gate {
  /** The project's gate language, set by the sender (not the visitor's browser). */
  locale: Locale;
  /** This page without `k`, for the reload button. */
  next: string;
}

function gateFor(req: Request, access?: Access): Gate {
  const url = new URL(req.url);
  url.searchParams.delete("k");
  return {
    locale: access?.lang ?? SYSTEM_LOCALE,
    next: url.pathname.startsWith(PREFIX) ? "/" : url.pathname + url.search,
  };
}

interface Shown {
  kind: GateKind;
  title: string;
  body: string;
  /** Only after a valid token. */
  project?: string;
}

function html(g: Gate, status: number, shown: Shown): Response {
  const t = (code: MsgCode) => formatMsg({ code }, g.locale);
  const page = gatePage({
    locale: g.locale,
    ...shown,
    projectLabel: t("share.preview"),
    share: {
      text: { protectedBy: t("share.protectedBy"), trouble: t("share.trouble"), contact: t("share.contact") },
    },
  });
  return secured(
    new Response(page, {
      status,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    }),
  );
}

/** Private, expired, revoked, closed: no project, no sender. */
function notice(g: Gate, status: number, kind: GateKind, title: MsgCode, detail: MsgCode): Response {
  const t = (code: MsgCode) => formatMsg({ code }, g.locale);
  return html(g, status, { kind, title: t(title), body: `<p>${t(detail)}</p>` });
}

/** The app does not answer. The visitor already holds the link, so the project shows. */
function offline(g: Gate, name: string): Response {
  const t = (code: MsgCode) => formatMsg({ code }, g.locale);
  return html(g, 502, {
    kind: "down",
    title: t("share.down"),
    project: escape(name),
    body: `<p>${t("share.downBody")}</p><a class="btn ghost" href="${escape(g.next)}">${t("share.reload")}</a>`,
  });
}

function validUntil(g: Gate, id: string): string {
  const end = live.get(id);
  if (!end) return "";
  const date = new Intl.DateTimeFormat(g.locale === "id" ? "id-ID" : "en-US", { dateStyle: "long" }).format(end);
  return `<p class="small">${formatMsg({ code: "share.validUntil", params: { date } }, g.locale)}</p>`;
}

/** Shows/hides the password; the only script on any gate page. */
const TOGGLE = `<script>(function(){var b=document.getElementById("eye"),i=document.getElementById("pw");b.hidden=false;b.addEventListener("click",function(){var s=i.type==="password";i.type=s?"text":"password";b.setAttribute("aria-pressed",String(s));b.setAttribute("aria-label",s?b.dataset.hide:b.dataset.show);i.focus()})})()</script>`;

function passwordForm(g: Gate, id: string, name: string, next: string, error?: string, status = 401): Response {
  const t = (code: MsgCode) => formatMsg({ code }, g.locale);
  const who = sender(id);
  const intro = who ? formatMsg({ code: "share.pwBy", params: { name: escape(who) } }, g.locale) : t("share.pwBody");
  const invalid = error ? ` aria-invalid="true" aria-describedby="pw-err"` : "";
  const body =
    `<p>${intro}</p>` +
    `<form class="pw" method="post" action="${PREFIX}login">` +
    `<input type="hidden" name="next" value="${escape(next)}">` +
    `<div class="fld"><label for="pw">${t("share.pwField")}</label>` +
    `<div class="wrap"><input id="pw" type="password" name="password" autofocus required autocomplete="current-password"${invalid}>` +
    `<button type="button" class="eye" id="eye" hidden aria-pressed="false" aria-label="${t("share.pwShow")}" data-show="${t("share.pwShow")}" data-hide="${t("share.pwHide")}">` +
    `<span class="on">${EYE}</span><span class="off">${EYE_OFF}</span></button></div>` +
    (error ? `<div class="err" id="pw-err" role="alert">${ALERT}<span>${error}</span></div>` : "") +
    `</div><button class="btn" type="submit">${t("share.pwSubmit")}</button></form>` +
    validUntil(g, id) +
    TOGGLE;
  return html(g, status, { kind: "key", title: t("share.pwTitle"), project: escape(name), body });
}

/** Wrong passwords per app: after MAX_FAILS within the window, the form refuses for a while. */
const fails = new Map<string, number[]>();
const FAIL_WINDOW_MS = 10 * 60_000;
const MAX_FAILS = 10;
const recentFails = (id: string) => (fails.get(id) ?? []).filter((t) => t > Date.now() - FAIL_WINDOW_MS);

/** Minutes until the form accepts again, or 0 when it does now. */
function lockedFor(id: string): number {
  const recent = recentFails(id);
  if (recent.length < MAX_FAILS) return 0;
  const opens = recent[recent.length - MAX_FAILS]! + FAIL_WINDOW_MS;
  return Math.max(1, Math.ceil((opens - Date.now()) / 60_000));
}

async function login(req: Request, g: Gate, id: string, name: string, access: Access, key: string): Promise<Response> {
  const form = await req.formData().catch(() => null);
  const next = safeNext(String(form?.get("next") ?? "/"));
  const locked = lockedFor(id);
  const lockedMsg = (min: number) => formatMsg({ code: "share.pwLocked", params: { min } }, g.locale);
  if (locked) return passwordForm(g, id, name, next, lockedMsg(locked), 429);
  const ok = access.password && (await Bun.password.verify(String(form?.get("password") ?? ""), access.password).catch(() => false));
  if (!ok) {
    fails.set(id, [...recentFails(id), Date.now()]);
    await Bun.sleep(600);
    const now = lockedFor(id);
    return passwordForm(g, id, name, next, now ? lockedMsg(now) : formatMsg({ code: "share.pwWrong" }, g.locale), now ? 429 : 401);
  }
  fails.delete(id);
  return secured(
    new Response(null, {
      status: 303,
      headers: { Location: next, "Set-Cookie": setCookie(COOKIE_PASSWORD, sign(key, "p", id, access.token, access.password!)), "Cache-Control": "no-store" },
    }),
  );
}

async function handle(req: Request, server: import("bun").Server<SocketData>): Promise<Response | undefined> {
  const host = (req.headers.get("host") ?? "").toLowerCase();
  const id = host.match(/^([a-z0-9-]+)\.share\.localhost(:\d+)?$/)?.[1];
  const url = new URL(req.url);
  const app = id ? getApp(id) : undefined;
  const store = load();
  const stored = id ? store.apps[id] : undefined;
  const g = gateFor(req, stored);
  if (!id || !app || !live.has(id)) {
    const why = id && app ? ended.get(id) : undefined;
    if (why === "expired") return notice(g, 410, "clock", "share.expired", "share.expiredBody");
    if (why === "stopped") return notice(g, 503, "down", "share.down", "share.downBody");
    return notice(g, 404, "off", "share.closed", "share.closedBody");
  }
  const end = live.get(id);
  if (end !== null && end !== undefined && end <= Date.now()) return notice(g, 410, "clock", "share.expired", "share.expiredBody");

  const access = stored ?? { protected: true, token: newToken(), duration: DEFAULT_DURATION };
  const path = url.pathname + url.search;
  const wasRevoked = (proof: string) => (access.revoked ?? []).some((r) => same(r, proof));

  if (url.pathname === `${PREFIX}logout`) {
    return secured(
      new Response(null, {
        status: 303,
        headers: [
          ["Location", "/"],
          ["Set-Cookie", setCookie(COOKIE_TOKEN, "", 0)],
          ["Set-Cookie", setCookie(COOKIE_PASSWORD, "", 0)],
        ],
      }),
    );
  }

  if (access.protected) {
    const k = url.searchParams.get("k");
    if (k !== null) {
      if (!same(k, access.token)) {
        return wasRevoked(sign(store.key, "k", id, k))
          ? notice(g, 410, "revoked", "share.revoked", "share.revokedBody")
          : notice(g, 403, "lock", "share.private", "share.privateBody");
      }
      url.searchParams.delete("k");
      return secured(
        new Response(null, {
          status: 303,
          headers: { Location: url.pathname + url.search, "Set-Cookie": setCookie(COOKIE_TOKEN, sign(store.key, "k", id, access.token)), "Cache-Control": "no-store" },
        }),
      );
    }
    const jar = cookies(req);
    const proof = jar.get(COOKIE_TOKEN) ?? "";
    if (!same(proof, sign(store.key, "k", id, access.token))) {
      return proof && wasRevoked(proof)
        ? notice(g, 410, "revoked", "share.revoked", "share.revokedBody")
        : notice(g, 403, "lock", "share.private", "share.privateBody");
    }
    if (access.password) {
      if (url.pathname === `${PREFIX}login` && req.method === "POST") return login(req, g, id, app.name, access, store.key);
      if (!same(jar.get(COOKIE_PASSWORD) ?? "", sign(store.key, "p", id, access.token, access.password))) {
        return passwordForm(g, id, app.name, req.method === "GET" ? path : "/");
      }
    }
  }

  const authority = await upstreamAuthority(app.port);
  if (!authority) return offline(g, app.name);
  if (isUpgrade(req)) return upgrade(req, server, `ws://${authority}:${app.port}${path}`);

  const headers = new Headers(req.headers);
  // Dev servers such as Vite only accept known hosts.
  headers.set("host", `localhost:${app.port}`);
  // Only the local gateway may say a request is local (see staticNotFound).
  headers.delete("x-forwarded-host");
  const appJar = appCookies(req);
  if (appJar) headers.set("cookie", appJar);
  else headers.delete("cookie");
  try {
    return secured(await forward(req, `http://${authority}:${app.port}${path}`, headers));
  } catch {
    forgetUpstream(app.port);
    return offline(g, app.name);
  }
}

export function startShareProxy() {
  try {
    Bun.serve<SocketData>({
      port: SHARE_PORT,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: handle,
      websocket: wsHandlers,
    });
    listening = true;
  } catch (err: any) {
    console.error(`Share gate is off (port ${SHARE_PORT}): ${err.message}`);
  }
}
