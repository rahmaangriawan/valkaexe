import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { toMsg, type Locale, type Msg } from "../shared/i18n";
import { E, M } from "../shared/messages";
import * as access from "./access";
import * as cfdns from "./cfdns";
import { HOME_DIR, listApps, type AppConfig } from "./registry";
import * as cloudflared from "./cloudflared";

/**
 * Online preview through Cloudflare Tunnel.
 *
 * - quick: one `cloudflared` process per app, random *.trycloudflare.com URL,
 *   no account needed.
 * - named: used once the machine is logged in to Cloudflare and a domain is
 *   set. One tunnel process serves every shared app at `<subdomain>.<domain>`,
 *   where the subdomain is the app's own choice or its id.
 *
 * In both modes the tunnel points at Palka's share gate (access.ts), never at
 * the app's port: the gate checks the private link, password and expiry, then
 * forwards to the app with a localhost Host header.
 *
 * The named tunnel routes every host that has a DNS record (`routed`), shared
 * or not, and runs while there is one. A share that ended, expired or whose app
 * stopped then shows Palka's page for it instead of Cloudflare's error 1033.
 */

export interface Share {
  mode: "quick" | "named";
  status: "starting" | "online" | "error";
  url?: string;
  error?: Msg;
}

interface Settings {
  domain?: string;
  tunnelId?: string;
  /** Hostnames that already have a DNS record pointing at the tunnel. */
  routed?: string[];
}

const CF_DIR = join(homedir(), ".cloudflared");
const CERT = join(CF_DIR, "cert.pem");
const SETTINGS_FILE = join(HOME_DIR, "settings.json");
const CONFIG_FILE = join(HOME_DIR, "cloudflared.yml");
const TUNNEL_NAME = "localapp-manager";
const QUICK_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const CONNECTED = /Registered tunnel connection/;

const shares = new Map<string, Share>();
const quickProcs = new Map<string, ChildProcess>();
const namedApps = new Map<string, AppConfig>();
let namedProc: ChildProcess | undefined;
/** The config the running named process was started with. */
let namedConfig = "";
let namedConnected = false;
let namedQueue: Promise<void> = Promise.resolve();
let loginProc: ChildProcess | undefined;
let loginUrl: string | undefined;
let loginTimer: ReturnType<typeof setTimeout> | undefined;
/** cloudflared waits for approval for a long time; give up sooner so the UI never stays stuck. */
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const LOGIN_URL = /https:\/\/dash\.cloudflare\.com\/argotunnel\S+/;

function bin(): string | null {
  return cloudflared.find();
}

function requireBin(): string {
  const path = bin();
  if (!path) throw E("tunnel.noBin");
  return path;
}

function loadSettings(): Settings {
  try {
    return JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveSettings(settings: Settings) {
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

async function exec(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([requireBin(), ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, out, err };
}

function lastLines(text: string, n = 3): string {
  return text.trim().split("\n").slice(-n).join(" ").slice(0, 400);
}

function waitExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("close", () => resolve()));
}

export function tunnelStatus() {
  const settings = loadSettings();
  const loggedIn = existsSync(CERT);
  return {
    installed: bin() !== null,
    /** cloudflared is being downloaded into PALKA_HOME/bin. */
    installing: cloudflared.installing(),
    brew: cloudflared.brewAvailable(),
    loggedIn,
    loginRunning: loginProc !== undefined,
    loginUrl: loginProc ? (loginUrl ?? null) : null,
    domain: settings.domain ?? null,
    mode: loggedIn && settings.domain ? ("named" as const) : ("quick" as const),
  };
}

export function setDomain(domain: string) {
  const value = domain.trim().toLowerCase();
  if (value && !/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(value)) {
    throw E("tunnel.domain");
  }
  const settings = loadSettings();
  if (value !== (settings.domain ?? "")) settings.routed = [];
  settings.domain = value || undefined;
  saveSettings(settings);
}

/** The subdomain an app is published on: its own choice, else its id. */
export const subdomainOf = (app: AppConfig) => app.subdomain || app.id;

/**
 * Normalizes a subdomain typed by the user. Empty means "use the app id".
 * It must be one DNS label and not clash with another app's subdomain.
 */
export function validateSubdomain(input: string, apps: AppConfig[], selfId: string): string | undefined {
  const value = input.trim().toLowerCase();
  if (!value) return undefined;
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(value)) throw E("tunnel.subdomain");
  const other = apps.find((a) => a.id !== selfId && subdomainOf(a) === value);
  if (other) throw E("tunnel.subdomainTaken", { subdomain: value, name: other.name });
  return value === selfId ? undefined : value;
}

/** Public hostname of an app on the named tunnel, or null while no domain is set. */
export function publicHost(app: AppConfig): string | null {
  const { domain } = loadSettings();
  return domain ? `${subdomainOf(app)}.${domain}` : null;
}

/** Whether Palka created a DNS record for this host (as far as this machine knows). */
export function isRouted(host: string | null): boolean {
  return host !== null && (loadSettings().routed ?? []).includes(host);
}

export interface DnsEntry {
  host: string;
  /** The app currently set to this hostname, if any. */
  appId: string | null;
  appName: string | null;
  shared: boolean;
}

/**
 * Tunnel DNS records as Cloudflare has them, matched to apps. Also re-syncs the
 * local list of routed hostnames, so records deleted on the dashboard are recreated
 * on the next share instead of being assumed present.
 */
export async function listDns(apps: AppConfig[]): Promise<{ zone: string; records: DnsEntry[] }> {
  const settings = loadSettings();
  const zone = await cfdns.zoneName();
  if (!settings.tunnelId) return { zone, records: [] };
  const records = await cfdns.listTunnelRecords(settings.tunnelId);
  saveSettings({ ...loadSettings(), routed: records.map((r) => r.name) });
  return {
    zone,
    records: records.map((r) => {
      const app = apps.find((a) => publicHost(a) === r.name);
      return { host: r.name, appId: app?.id ?? null, appName: app?.name ?? null, shared: app ? shares.has(app.id) : false };
    }),
  };
}

/**
 * Deletes the DNS record of `host`. An app shared on it is taken offline first,
 * since its address would stop resolving anyway.
 */
export async function removeDns(host: string, apps: AppConfig[]) {
  const settings = loadSettings();
  if (!settings.tunnelId) return;
  for (const app of apps) if (publicHost(app) === host && shares.has(app.id)) await unshare(app.id);
  await cfdns.deleteTunnelRecord(settings.tunnelId, host);
  const after = loadSettings();
  saveSettings({ ...after, routed: (after.routed ?? []).filter((h) => h !== host) });
  await syncNamed();
}

/** Opens Cloudflare's browser authorization; cert.pem appears once approved. */
export function login() {
  if (existsSync(CERT)) throw E("tunnel.connected");
  if (loginProc) return;
  const child = spawn(requireBin(), ["tunnel", "login"], { stdio: ["ignore", "pipe", "pipe"] });
  loginProc = child;
  loginUrl = undefined;
  const scan = (chunk: Buffer) => {
    const found = chunk.toString().match(LOGIN_URL);
    if (found && loginProc === child) loginUrl = found[0];
  };
  child.stdout?.on("data", scan);
  child.stderr?.on("data", scan);
  const done = () => {
    if (loginProc !== child) return;
    loginProc = undefined;
    loginUrl = undefined;
    clearTimeout(loginTimer);
  };
  child.once("close", done);
  child.once("error", done);
  clearTimeout(loginTimer);
  loginTimer = setTimeout(() => {
    if (loginProc === child) child.kill("SIGTERM");
  }, LOGIN_TIMEOUT_MS);
}

/** Stops a pending browser authorization, e.g. after it was opened in the wrong browser. */
export function cancelLogin() {
  const child = loginProc;
  if (!child) return;
  loginProc = undefined;
  loginUrl = undefined;
  clearTimeout(loginTimer);
  child.kill("SIGTERM");
}

export function getShare(id: string): Share | null {
  return shares.get(id) ?? null;
}

/** `lang`: the dashboard's language, used as the gate language if none was chosen yet. */
export function share(app: AppConfig, lang?: Locale) {
  const current = shares.get(app.id);
  if (current && current.status !== "error") return;
  if (current) unshareNow(app.id);
  requireBin();
  access.listeningOrThrow();
  access.start(app.id, lang);
  if (tunnelStatus().mode === "named") shareNamed(app);
  else shareQuick(app);
}

/**
 * Ends a share. On the named tunnel its host stays routed, so visitors get the
 * gate page for `reason`; no restart, other shares are not interrupted.
 */
export async function unshare(id: string, reason?: access.EndReason) {
  if (shares.has(id)) unshareNow(id, reason);
}

function unshareNow(id: string, reason?: access.EndReason) {
  namedApps.delete(id);
  shares.delete(id);
  access.stop(id, reason);
  const child = quickProcs.get(id);
  quickProcs.delete(id);
  child?.kill("SIGTERM");
}

function shareQuick(app: AppConfig) {
  const state: Share = { mode: "quick", status: "starting" };
  shares.set(app.id, state);
  const child = spawn(
    requireBin(),
    [
      "tunnel",
      "--no-autoupdate",
      "--url",
      `http://127.0.0.1:${access.SHARE_PORT}`,
      "--http-host-header",
      access.shareHostHeader(app.id),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  quickProcs.set(app.id, child);

  let output = "";
  let connected = false;
  const onData = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-8000);
    state.url ??= output.match(QUICK_URL)?.[0];
    connected ||= CONNECTED.test(output);
    if (state.url && connected) state.status = "online";
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.once("error", (err) => {
    state.status = "error";
    state.error = toMsg(err);
  });
  child.once("close", () => {
    if (quickProcs.get(app.id) !== child) return; // unshared on purpose
    quickProcs.delete(app.id);
    state.status = "error";
    state.error = M("tunnel.stopped", { output: lastLines(output) });
  });
}

function shareNamed(app: AppConfig) {
  const { domain } = loadSettings();
  const host = `${subdomainOf(app)}.${domain}`;
  const state: Share = { mode: "named", status: "starting", url: `https://${host}` };
  shares.set(app.id, state);

  void (async () => {
    try {
      const tunnelId = await ensureTunnel();
      const settings = loadSettings();
      if (!settings.routed?.includes(host)) {
        const res = await exec(["tunnel", "route", "dns", tunnelId, host]);
        if (res.code !== 0) throw E("tunnel.dns", { host, output: lastLines(res.err) });
        saveSettings({ ...settings, routed: [...(settings.routed ?? []), host] });
      }
      if (shares.get(app.id) !== state) return; // unshared meanwhile
      namedApps.set(app.id, app);
      await syncNamed();
      if (shares.get(app.id) === state && namedConnected && state.status === "starting") state.status = "online";
    } catch (err: any) {
      state.status = "error";
      state.error = toMsg(err);
    }
  })();
}

async function ensureTunnel(): Promise<string> {
  const settings = loadSettings();
  const credentials = (id: string) => join(CF_DIR, `${id}.json`);
  if (settings.tunnelId && existsSync(credentials(settings.tunnelId))) return settings.tunnelId;

  const find = async (): Promise<string | undefined> => {
    const res = await exec(["tunnel", "list", "--output", "json", "--name", TUNNEL_NAME]);
    if (res.code !== 0) throw E("tunnel.list", { output: lastLines(res.err) });
    const list = JSON.parse(res.out || "[]") as { id: string; name: string }[] | null;
    return list?.find((t) => t.name === TUNNEL_NAME)?.id;
  };

  let id = await find();
  if (!id) {
    const res = await exec(["tunnel", "create", TUNNEL_NAME]);
    if (res.code !== 0) throw E("tunnel.create", { output: lastLines(res.err) });
    id = await find();
  }
  if (!id) throw E("tunnel.missing");
  if (!existsSync(credentials(id))) {
    throw E("tunnel.noCreds", { name: TUNNEL_NAME });
  }
  saveSettings({ ...loadSettings(), tunnelId: id });
  return id;
}

/**
 * Brings the named process in line with the routed hosts: started, restarted
 * with a new config, or stopped when nothing is routed. Serialized, since each
 * run rewrites the shared config file.
 */
export function syncNamed(): Promise<void> {
  namedQueue = namedQueue.then(applyNamed, applyNamed);
  return namedQueue;
}

/** One ingress rule per routed host; a host whose app is gone gets the gate's "closed" page. */
function namedIngress(): string | null {
  const settings = loadSettings();
  if (!settings.tunnelId || tunnelStatus().mode !== "named" || !existsSync(join(CF_DIR, `${settings.tunnelId}.json`))) return null;
  const hosts = settings.routed ?? [];
  if (hosts.length === 0) return null;
  const apps = listApps();
  const rules = hosts.map((host) => {
    const app = apps.find((a) => publicHost(a) === host);
    return (
      `  - hostname: ${host}\n` +
      `    service: http://127.0.0.1:${access.SHARE_PORT}\n` +
      `    originRequest:\n` +
      `      httpHostHeader: ${app ? access.shareHostHeader(app.id) : "share.localhost"}\n`
    );
  });
  return (
    `tunnel: ${settings.tunnelId}\n` +
    `credentials-file: ${join(CF_DIR, `${settings.tunnelId}.json`)}\n` +
    `ingress:\n${rules.join("")}  - service: http_status:404\n`
  );
}

async function applyNamed() {
  const config = namedIngress();
  if (namedProc && config === namedConfig) return;
  if (namedProc) {
    const old = namedProc;
    namedProc = undefined;
    namedConnected = false;
    old.kill("SIGTERM");
    await waitExit(old);
  }
  namedConfig = "";
  if (!config) return;
  const path = bin();
  if (!path) return;

  writeFileSync(CONFIG_FILE, config);
  const child = spawn(path, ["tunnel", "--no-autoupdate", "--config", CONFIG_FILE, "run"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  namedProc = child;
  namedConfig = config;
  const mine = () => [...namedApps.keys()].map((id) => shares.get(id)).filter((s) => s?.mode === "named");

  let output = "";
  const onData = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-8000);
    if (namedProc === child && CONNECTED.test(output)) {
      namedConnected = true;
      for (const s of mine()) if (s!.status === "starting") s!.status = "online";
    }
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.once("close", () => {
    if (namedProc !== child) return; // replaced or stopped on purpose
    namedProc = undefined;
    namedConfig = "";
    namedConnected = false;
    for (const s of mine()) {
      s!.status = "error";
      s!.error = M("tunnel.stopped", { output: lastLines(output) });
    }
    namedApps.clear();
  });
}

/** Synchronous best-effort cleanup for daemon shutdown. */
export function killAllTunnels() {
  for (const child of quickProcs.values()) child.kill("SIGTERM");
  namedProc?.kill("SIGTERM");
  loginProc?.kill("SIGTERM");
}
