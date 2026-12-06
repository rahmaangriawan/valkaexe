import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import qrcode from "qrcode-generator";
import { announcementActive, type Announcement } from "../shared/announcement";
import { fmtDate, fmtNum, getLocale, getLocalePref, setLocalePref, t, tm, tx, useLocale, type Key, type LocalePref, type Msg } from "./i18n";

/* ───────── Types & helpers ───────── */

type Status = "stopped" | "starting" | "running" | "crashed";

interface Share {
  mode: "quick" | "named";
  status: "starting" | "online" | "error";
  url?: string;
  /** The address to hand out: url plus ?k=<token> while the share is protected. */
  link?: string;
  error?: Msg;
}

type ShareDuration = "24h" | "7d" | "none";

interface ShareAccess {
  protected: boolean;
  hasPassword: boolean;
  duration: ShareDuration;
  /** Only while shared; null means no end. */
  expiresAt: number | null;
  token: string | null;
  /** Gate page language; null until chosen (the dashboard's language then). */
  lang?: "id" | "en" | null;
  /** Name on the password page. null: the macOS account name; "": hidden. */
  sender?: string | null;
  accountName?: string | null;
}

interface App {
  id: string;
  name: string;
  path: string;
  kind: "node" | "static";
  port: number;
  pm?: string;
  framework?: string;
  script?: string;
  command?: string;
  group?: string;
  subdomain?: string;
  /** `<subdomain>.<domain>` once a Cloudflare domain is set. */
  publicHost?: string | null;
  /** Palka created a DNS record for publicHost. */
  dnsRecord?: boolean;
  autostart?: boolean;
  status: Status;
  pid?: number;
  startedAt?: number;
  exitCode?: number;
  lastError?: string;
  /** Palka's reading of a crash (port clash) or of a starting app on the wrong port. */
  reason?: Msg;
  share?: Share | null;
  access?: ShareAccess;
  localUrl?: string | null;
  usage?: { cpu: number; mem: number } | null;
  /** The project has a .palkaignore. */
  palkaignore?: boolean;
  deploy?: {
    phase: DeployPhase;
    pct?: number;
    targetId?: string;
    last?: { status: "ok" | "failed" | "cancelled"; at: string; targetId: string };
  };
}

type DeployPhase = "idle" | "building" | "checking" | "uploading" | "verifying";

interface AutostartInfo {
  enabled: boolean;
  managed: boolean;
}

interface UpdateInstall {
  phase: "checking" | "downloading" | "verifying" | "installing" | "restarting" | "done" | "failed" | "rolledBack";
  from: string;
  to?: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  restarted?: string[];
  failed?: string[];
  shares?: { name: string; before?: string; after?: string; status: "online" | "failed" }[];
}

interface UpdateInfo {
  version: string;
  supported: boolean;
  enabled: boolean;
  checking: boolean;
  lastCheck: string | null;
  error: string | null;
  latest: { version: string; notes?: string; published?: string; size?: number } | null;
  available: boolean;
  /** Install queued with "Later": waits until no app is running. */
  later: { since: string; version: string } | null;
  install: UpdateInstall | null;
  /** From the signed latest.json (src/shared/announcement.ts); null when there is none or it expired. */
  announcement: Announcement | null;
}

const UPDATE_PHASE: Record<UpdateInstall["phase"], Key> = {
  checking: "Checking…",
  downloading: "Downloading…",
  verifying: "Checking the download…",
  installing: "Installing…",
  restarting: "Restarting the daemon…",
  done: "Installed",
  failed: "Failed",
  rolledBack: "Rolled back",
};
const updateRunning = (i: UpdateInstall | null | undefined) => !!i && !["done", "failed", "rolledBack"].includes(i.phase);

interface TunnelInfo {
  installed: boolean;
  installing: boolean;
  brew: boolean;
  loggedIn: boolean;
  loginRunning: boolean;
  loginUrl: string | null;
  domain: string | null;
  mode: "quick" | "named";
}

interface Detection {
  path: string;
  name: string;
  kind: "node" | "static";
  pm?: string;
  framework?: string;
  scripts: Record<string, string>;
  script?: string;
  suggestedPort?: number;
  registered?: boolean;
}

/** Type shown on rows; older registry entries may lack a framework. */
const typeLabel = (d: { kind: "node" | "static"; framework?: string }) => {
  const fw = d.framework === "HTML statis" ? "Static HTML" : (d.framework ?? (d.kind === "static" ? "Static HTML" : "Node"));
  return fw === "Static HTML" ? t("Static HTML") : fw;
};

async function api<T>(path: string, method = "GET", data?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: method === "GET" ? undefined : { "Content-Type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(data ?? {}),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok)
    throw Object.assign(
      new Error(payload.code ? tm({ code: payload.code, params: payload.params }) : (payload.error ?? t("Request failed ({status})", { status: res.status }))),
      { code: payload.code as string | undefined },
    );
  return payload as T;
}

const STATUS_LABEL: Record<Status, Key> = {
  stopped: "Stopped",
  starting: "Starting…",
  running: "Running",
  crashed: "Crashed",
};

/** Shown when it has not expired and its id was not hidden here. The daemon checks too; this covers a stale poll. */
const showAnnouncement = (a: Announcement | null | undefined, hidden: string | null): a is Announcement =>
  !!a && a.id !== hidden && announcementActive(a);

/** localStorage can throw (private windows, blocked site data). */
const store = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {}
  },
};

type Theme = "auto" | "light" | "dark";
const THEME_LABEL: Record<Theme, Key> = { auto: "auto", light: "light", dark: "dark" };
const LANG_LABEL: Record<LocalePref, Key> = { auto: "auto", en: "English", id: "Indonesian" };

function applyTheme(theme: Theme) {
  if (theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

const savedTheme = store.get("lam-theme");
const initialTheme: Theme = savedTheme === "light" || savedTheme === "dark" ? savedTheme : "auto";
applyTheme(initialTheme);

function uptime(since?: number): string {
  if (!since) return "";
  const m = Math.floor((Date.now() - since) / 60_000);
  if (m < 1) return t("just now");
  if (m < 60) return t("{m}m", { m });
  const h = Math.floor(m / 60);
  if (h < 24) return t("{h}h {m}m", { h, m: m % 60 });
  return t("{d}d {h}h", { d: Math.floor(h / 24), h: h % 24 });
}

const stripUrl = (url: string) => url.replace(/^https?:\/\//, "");
const openUrl = (app: App) => app.localUrl ?? `http://localhost:${app.port}`;
const commandLabel = (app: App) =>
  app.command ? t("custom command") : app.kind === "static" ? t("static server") : `${app.pm ?? "npm"} run ${app.script ?? "dev"}`;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isMac ? "⌘" : "Ctrl";

/* ───────── Icons ───────── */

const ICONS: Record<string, ReactNode> = {
  search: (
    <>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </>
  ),
  plus: <path d="M8 3v10M3 8h10" />,
  chev: <path d="M4.5 6.25L8 9.75l3.5-3.5" />,
  stop: <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none" />,
  play: <path d="M5 3.2v9.6L12.8 8z" fill="currentColor" stroke="none" />,
  retry: <path d="M13 8a5 5 0 11-1.6-3.7M13 2.5V5h-2.5" />,
  globe: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M2 8h12M8 2c2.2 2 2.2 10 0 12M8 2c-2.2 2-2.2 10 0 12" />
    </>
  ),
  folder: <path d="M2 4.5h4l1.5 1.5H14v6.5H2z" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5v-2a1 1 0 00-1-1h-6a1 1 0 00-1 1v6a1 1 0 001 1h2" />
    </>
  ),
  x: <path d="M4 4l8 8M12 4l-8 8" />,
  list: <path d="M3 4h10M3 8h10M3 12h10" />,
  grid: (
    <>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
    </>
  ),
  terminal: (
    <>
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      <path d="M4.5 6l2 2-2 2M8.5 10h3" />
    </>
  ),
  code: <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" />,
  trash: <path d="M3 4.5h10M6.5 4.5v-2h3v2M4.5 4.5l.5 9h6l.5-9" />,
  sliders: (
    <>
      <path d="M2 5h6.5M12.5 5H14M2 11h1.5M7.5 11H14" />
      <circle cx="10.5" cy="5" r="1.8" />
      <circle cx="5.5" cy="11" r="1.8" />
    </>
  ),
  back: <path d="M10 3L5 8l5 5" />,
  ext: <path d="M6 3.5h6.5V10M12.5 3.5L4.5 11.5" />,
  qr: (
    <>
      <rect x="2" y="2" width="4.5" height="4.5" rx="0.8" />
      <rect x="9.5" y="2" width="4.5" height="4.5" rx="0.8" />
      <rect x="2" y="9.5" width="4.5" height="4.5" rx="0.8" />
      <path d="M9.5 9.5h2v2h-2zM12.5 12.5H14V14h-1.5z" />
    </>
  ),
  theme: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 2a6 6 0 010 12z" fill="currentColor" stroke="none" />
    </>
  ),
  check: <path d="M3.5 8.5l3 3 6-7" />,
  alert: <path d="M8 2.5l6 11H2zM8 7v3M8 12v.4" />,
  keyboard: (
    <>
      <rect x="1.5" y="4" width="13" height="8.5" rx="2" />
      <path d="M4.5 7h1M7.5 7h1M10.5 7h1M5 9.8h6" />
    </>
  ),
  crash: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 5v3.5M8 11v.3" />
    </>
  ),
  upload: <path d="M8 11V3M4.5 6.5L8 3l3.5 3.5M3 13.5h10" />,
  eye: (
    <>
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  lock: (
    <>
      <rect x="3" y="7" width="10" height="7" rx="1.8" />
      <path d="M5.5 7V5a2.5 2.5 0 015 0v2" />
    </>
  ),
  up: <path d="M8 13V3M4 7l4-4 4 4" />,
  bell: <path d="M4 11V7a4 4 0 018 0v4l1 1.5H3zM6.5 14h3" />,
  laptop: (
    <>
      <rect x="3" y="3.5" width="10" height="7" rx="1.2" />
      <path d="M1.5 12.5h13" />
    </>
  ),
  server: (
    <>
      <rect x="2.5" y="2.5" width="11" height="4.5" rx="1.2" />
      <rect x="2.5" y="9" width="11" height="4.5" rx="1.2" />
      <path d="M5 4.75h.01M5 11.25h.01M8 4.75h3M8 11.25h3" />
    </>
  ),
};

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICONS[name]}
    </svg>
  );
}

/** A notice from the signed latest.json. Its text is the publisher's, shown as plain text (never as HTML). */
function AnnouncementBanner({ a, onHide }: { a: Announcement; onHide: (id: string) => void }) {
  // The daemon accepts only https; checked again because this is what gets opened.
  const url = a.url && /^https:\/\//i.test(a.url) ? a.url : null;
  return (
    <div className="banner ann" role="status">
      <Icon name="bell" />
      <span className="ann-text">
        <b>{a.title}</b>
        {a.body && <span className="ann-body">{a.body}</span>}
      </span>
      {url && (
        <a className="btn sm" href={url} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}>
          {t("Open")} <Icon name="ext" size={12} />
        </a>
      )}
      <button className="act" aria-label={t("Hide this announcement")} title={t("Hide this announcement")} onClick={() => onHide(a.id)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

/**
 * Palka icon: a pill whose door sits between "local" (lock) and "live" (globe).
 * While the daemon runs the door swings open, the light side warms up and the rays show.
 */
function Logo({ size = 26, open = true }: { size?: number; open?: boolean }) {
  return (
    <svg className={`palka-mark ${open ? "open" : ""}`} width={size} height={size} viewBox="0 0 100 100" fill="none" aria-hidden="true">
      <rect width="100" height="100" rx="24" fill="#0e1110" />
      <g transform="translate(7 7) scale(0.86)">
        <path className="palka-rays" d="M50 14V7M40 18L35 13M60 18L65 13" stroke="#C5F04A" strokeWidth="5" strokeLinecap="round" />
        <rect x="9" y="27" width="82" height="48" rx="23" stroke="#C5F04A" strokeWidth="6" />
        <g className="palka-leaf">
          <path d="M48 31L65 23Q69 21 69 28V74Q69 79 64 76L48 67Z" fill="#C5F04A" />
          <circle cx="60" cy="51" r="2.7" fill="#11150A" />
        </g>
        <circle className="palka-knob" cx="33" cy="51" r="8" fill="#C5F04A" />
      </g>
    </svg>
  );
}

const FW_TILES: Record<string, [label: string, color: string]> = {
  "Next.js": ["N", ""],
  Astro: ["A", "var(--fw-orange)"],
  Vite: ["V", "var(--fw-purple)"],
  Nuxt: ["Nx", "var(--fw-green)"],
  "Static HTML": ["H", "var(--warn)"],
  "HTML statis": ["H", "var(--warn)"],
  SvelteKit: ["S", "var(--fw-orange)"],
  Remix: ["R", "var(--net)"],
  Gatsby: ["G", "var(--fw-purple)"],
  "Create React App": ["CR", "var(--net)"],
  Node: ["JS", "var(--live)"],
};

function Fw({ of, className = "fw" }: { of: { kind: "node" | "static"; framework?: string }; className?: string }) {
  const label = typeLabel(of);
  const tile = FW_TILES[label] ?? [label.slice(0, 2), "var(--muted)"];
  const style = label === "Next.js" ? { background: "#000", color: "#fff" } : { color: tile[1] };
  return (
    <span className={className} style={style} title={label}>
      {tile[0]}
    </span>
  );
}

const GROUP_COLORS = ["var(--live)", "var(--net)", "var(--warn)", "var(--fw-purple)", "var(--fw-orange)", "var(--fw-green)"];

/* ───────── Sparkline ───────── */

const SAMPLES = 60;

function Spark({ data, floor, color, area }: { data: number[]; floor: number; color: string; area?: boolean }) {
  const w = area ? 100 : 64;
  const h = area ? 34 : 22;
  const attrs = area ? { preserveAspectRatio: "none" } : { width: w, height: h };
  if (data.length < 2) {
    return (
      <svg className="spark" viewBox={`0 0 ${w} ${h}`} {...attrs} aria-hidden="true">
        <path d={`M0 ${h - 3}H${w}`} stroke="var(--faint)" strokeWidth="1" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
      </svg>
    );
  }
  const top = Math.max(floor, ...data);
  const step = w / (SAMPLES - 1);
  const pts = data.map((v, i) => {
    const x = w - (data.length - 1 - i) * step;
    const y = h - 2 - (v / top) * (h - 5);
    return `${x.toFixed(1)} ${y.toFixed(1)}`;
  });
  const line = `M${pts.join("L")}`;
  const x0 = (w - (data.length - 1) * step).toFixed(1);
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} {...attrs} aria-hidden="true">
      {area && <path d={`${line}L${w} ${h}L${x0} ${h}Z`} fill={color} opacity="0.14" />}
      <path d={line} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/* ───────── QR ───────── */

function QrCode({ text }: { text: string }) {
  const d = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 3;
    let path = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) path += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    return { path, size: n + quiet * 2 };
  }, [text]);
  return (
    <svg className="qr" viewBox={`0 0 ${d.size} ${d.size}`} shapeRendering="crispEdges" role="img" aria-label={t("QR code for the share link")}>
      <rect width={d.size} height={d.size} fill="#fff" />
      <path d={d.path} fill="#000" />
    </svg>
  );
}

/* ───────── Toasts ───────── */

interface ToastData {
  id: number;
  kind: "ok" | "err" | "undo";
  text: string;
  action?: { label: string; run: () => void };
}

const TOAST_MS = { ok: 3500, err: 7000, undo: 5000 };

function Toast({ toast, onClose }: { toast: ToastData; onClose: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onClose, TOAST_MS[toast.kind]);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className={`toast ${toast.kind === "err" ? "err" : ""}`} role={toast.kind === "err" ? "alert" : "status"}>
      {toast.kind === "ok" && <span className="lamp running" />}
      {toast.kind === "err" && <Icon name="alert" />}
      {toast.kind === "undo" && <Icon name="trash" />}
      <span className="msg">{toast.text}</span>
      {toast.action && (
        <button
          className="undo"
          onClick={() => {
            toast.action!.run();
            onClose();
          }}
        >
          {toast.action.label}
        </button>
      )}
      <button className="ib" onClick={onClose} aria-label={t("Dismiss notification")}>
        <Icon name="x" size={14} />
      </button>
      {toast.kind === "undo" && <i className="prog" style={{ animationDuration: `${TOAST_MS.undo}ms` }} />}
    </div>
  );
}

/* ───────── Dialog shell ───────── */

function Dialog(props: { label: string; width: number; top?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      before?.focus?.();
    };
  }, []);
  return (
    <div className={`scrim ${props.top ? "top" : ""}`} onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div ref={ref} className="dlg" role="dialog" aria-modal="true" aria-label={props.label} tabIndex={-1} style={{ maxWidth: props.width, outline: "none" }}>
        {props.children}
      </div>
    </div>
  );
}

function DialogHead({ title, sub, onClose }: { title: string; sub?: string; onClose: () => void }) {
  return (
    <div className="dlg-head">
      <div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      <button className="ib" onClick={onClose} aria-label={t("Close")}>
        <Icon name="x" />
      </button>
    </div>
  );
}

function GroupInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label className="field">
      {t("Group (optional)")}
      <input list="lam-groups" value={value} placeholder={t("e.g. Client A")} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

/* ───────── Add app ───────── */

function AddDialog({ onClose, onDone }: { onClose: () => void; onDone: (app: App) => void }) {
  const [path, setPath] = useState("");
  const [found, setFound] = useState<Detection | null>(null);
  const [name, setName] = useState("");
  const [port, setPort] = useState("");
  const [script, setScript] = useState("");
  const [group, setGroup] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function detect(target = path) {
    if (!target.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const d = await api<Detection>("/api/detect", "POST", { path: target.trim() });
      setFound(d);
      setPath(d.path);
      setName(d.name);
      setPort(String(d.suggestedPort ?? ""));
      setScript(d.script ?? "");
    } catch (err: any) {
      setFound(null);
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function pick() {
    try {
      const res = await api<{ path: string | null }>("/api/pick-folder", "POST", { lang: getLocale() });
      if (res.path) {
        setPath(res.path);
        void detect(res.path);
      }
    } catch (err: any) {
      setError(err.message);
    }
  }

  async function save() {
    if (!found) return;
    setBusy(true);
    setError(null);
    try {
      const app = await api<App>("/api/apps", "POST", {
        path: found.path,
        name,
        port: port ? Number(port) : undefined,
        script: script || undefined,
        group,
      });
      onDone(app);
    } catch (err: any) {
      setError(err.message);
      setBusy(false);
    }
  }

  const scripts = found ? Object.keys(found.scripts) : [];
  return (
    <Dialog label={t("Add app")} width={560} onClose={onClose}>
      <DialogHead title={t("Add app")} sub={t("Pick a project folder. App type, script and port are detected automatically.")} onClose={onClose} />
      <form
        className="dlg-body"
        onSubmit={(e) => {
          e.preventDefault();
          void (found && !found.registered ? save() : detect());
        }}
      >
        <div className="pathrow">
          <label className="pathinp">
            <Icon name="folder" />
            <input
              className="mono"
              autoFocus
              value={path}
              placeholder="~/Projects/my-app"
              aria-label={t("Project folder")}
              onChange={(e) => {
                setPath(e.target.value);
                setFound(null);
              }}
            />
          </label>
          <button type="button" className="btn" onClick={pick}>
            {t("Choose folder…")}
          </button>
          <button type="button" className="btn" disabled={busy || !path.trim()} onClick={() => detect()}>
            {t("Detect")}
          </button>
        </div>
        {found && (
          <>
            <div className="rowx">
              <Fw of={found} />
              <span className="muted">
                {t("Detected:")} <b style={{ color: "var(--text)" }}>{typeLabel(found)}</b>
                {found.pm ? ` · ${found.pm}` : ""}
                {found.registered ? ` · ${t("this folder is already registered")}` : ""}
              </span>
            </div>
            {!found.registered && (
              <div className="grid">
                <label className="field">
                  {t("Name")}
                  <input value={name} onChange={(e) => setName(e.target.value)} />
                </label>
                <label className="field">
                  Port
                  <input className="mono" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} />
                </label>
                {scripts.length > 0 && (
                  <label className="field">
                    Script
                    <select value={script} onChange={(e) => setScript(e.target.value)}>
                      {scripts.map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                    </select>
                  </label>
                )}
                <GroupInput value={group} onChange={setGroup} />
              </div>
            )}
          </>
        )}
        {error && <p className="err">{error}</p>}
      </form>
      <div className="dlg-foot">
        <button className="btn sp" onClick={onClose}>
          {t("Cancel")}
        </button>
        <button className="btn pri" disabled={busy || !found || found.registered} onClick={save}>
          {t("Save")}
        </button>
      </div>
    </Dialog>
  );
}

/* ───────── Scan folder ───────── */

function ScanDialog({ onClose, onDone }: { onClose: () => void; onDone: (count: number) => void }) {
  const [path, setPath] = useState(() => store.get("lam-scan-path") ?? "");
  const [found, setFound] = useState<Detection[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [group, setGroup] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function scan(target = path) {
    if (!target.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const list = await api<Detection[]>("/api/scan", "POST", { path: target.trim(), all: true });
      setFound(list);
      setPicked(new Set(list.filter((d) => !d.registered).map((d) => d.path)));
      store.set("lam-scan-path", target.trim());
    } catch (err: any) {
      setFound(null);
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (path) void scan();
  }, []);

  async function pick() {
    try {
      const res = await api<{ path: string | null }>("/api/pick-folder", "POST", { lang: getLocale() });
      if (res.path) {
        setPath(res.path);
        void scan(res.path);
      }
    } catch (err: any) {
      setError(err.message);
    }
  }

  async function importAll() {
    setBusy(true);
    setError(null);
    const errors: string[] = [];
    let ok = 0;
    // One at a time, so each app gets its own port.
    for (const target of picked) {
      try {
        await api("/api/apps", "POST", { path: target, group });
        ok++;
      } catch (err: any) {
        errors.push(`${target.split("/").pop()}: ${err.message}`);
      }
    }
    if (errors.length === 0) return onDone(ok);
    setError(errors.join(" · "));
    await scan();
    setBusy(false);
  }

  const toggle = (p: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(p)) next.add(p);
      return next;
    });
  const fresh = found?.filter((d) => !d.registered) ?? [];

  return (
    <Dialog label={t("Scan folder")} width={640} onClose={onClose}>
      <DialogHead title={t("Scan folder")} sub={t("Projects are searched up to 3 levels inside the parent folder.")} onClose={onClose} />
      <div className="dlg-body">
        <form
          className="pathrow"
          onSubmit={(e) => {
            e.preventDefault();
            void scan();
          }}
        >
          <label className="pathinp">
            <Icon name="folder" />
            <input
              className="mono"
              autoFocus
              value={path}
              placeholder="~/Projects"
              aria-label={t("Parent folder")}
              onChange={(e) => setPath(e.target.value)}
            />
          </label>
          <button type="button" className="btn" onClick={pick}>
            {t("Choose folder…")}
          </button>
          <button className="btn sq" disabled={busy || !path.trim()} aria-label={t("Scan again")} title={t("Scan")}>
            <Icon name="retry" />
          </button>
        </form>
        {error && <p className="err">{error}</p>}
        {found && (
          <>
            <div className="pjhead">
              <span className="cap">
                {t("{n} found", { n: found.length })} · {t("{n} selected", { n: picked.size })}
              </span>
              {fresh.length > 0 && (
                <button
                  className="link"
                  onClick={() => setPicked(picked.size ? new Set() : new Set(fresh.map((d) => d.path)))}
                >
                  {picked.size ? t("Clear selection") : t("Select all")}
                </button>
              )}
            </div>
            {found.length === 0 ? (
              <p className="note">{t("No projects in this folder. Try another parent folder.")}</p>
            ) : (
              <div className="pjlist">
                {found.map((d) => {
                  const on = picked.has(d.path);
                  return (
                    <label key={d.path} className={`pj ${d.registered ? "reg" : ""}`}>
                      <input type="checkbox" checked={on} disabled={d.registered} onChange={() => toggle(d.path)} />
                      <span className={`ck ${on ? "on" : ""} ${d.registered ? "dash" : ""}`}>
                        <Icon name="check" size={12} />
                      </span>
                      <Fw of={d} />
                      <span className="grow">
                        <b className="ell">{d.name}</b>
                        <small className="ell">
                          {d.path.replace(path.replace(/\/+$/, "") + "/", "")} · {typeLabel(d)}
                          {d.pm ? ` · ${d.pm}` : ""}
                        </small>
                      </span>
                      <span className="p">{d.registered ? t("Already registered") : d.script ? `run ${d.script}` : t("static")}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </>
        )}
        {!found && !error && <p className="note">{busy ? t("Scanning…") : t("Choose the parent folder that holds your projects.")}</p>}
      </div>
      <div className="dlg-foot">
        <label className="rowx muted" style={{ fontSize: 12 }}>
          {t("Add to group")}
          <input
            className="inp"
            style={{ width: 150 }}
            list="lam-groups"
            value={group}
            placeholder={t("No group")}
            onChange={(e) => setGroup(e.target.value)}
          />
        </label>
        <button className="btn sp" onClick={onClose}>
          {t("Cancel")}
        </button>
        <button className="btn pri" disabled={busy || picked.size === 0} onClick={importAll}>
          {busy && found ? t("Importing…") : t("Import {n} apps", { n: picked.size })}
        </button>
      </div>
    </Dialog>
  );
}

/* ───────── Online preview (tunnel) settings ───────── */

function TunnelDialog(props: { tunnel: TunnelInfo; onChange: (t: TunnelInfo) => void; onClose: () => void }) {
  const { tunnel } = props;
  const [domain, setDomain] = useState(tunnel.domain ?? "");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  function copyLoginUrl(url: string) {
    navigator.clipboard.writeText(url).then(
      () => setCopied(true),
      () => setError(t("Could not copy to the clipboard")),
    );
  }

  async function post(data: object) {
    setError(null);
    setCopied(false);
    try {
      props.onChange(await api<TunnelInfo>("/api/tunnel", "POST", data));
    } catch (err: any) {
      setError(err.message);
    }
  }

  const [installing, setInstalling] = useState(false);
  async function install() {
    setError(null);
    setInstalling(true);
    try {
      props.onChange(await api<TunnelInfo>("/api/tunnel/install", "POST"));
    } catch (err: any) {
      setError(err.message);
    } finally {
      setInstalling(false);
    }
  }

  return (
    <Dialog label={t("Online preview")} width={560} onClose={props.onClose}>
      <DialogHead title={t("Online preview")} sub={t("Open local apps to the internet through Cloudflare Tunnel.")} onClose={props.onClose} />
      <div className="dlg-body">
        {!tunnel.installed ? (
          <>
            <p>{t("cloudflared is not installed.")}</p>
            <p className="note">
              {t("Palka can download the official build from Cloudflare's GitHub releases into its own folder. The file is checked against the sha256 GitHub publishes before it is used.")}
            </p>
            <p className="rowx">
              <button className="btn pri" disabled={installing || tunnel.installing} onClick={() => void install()}>
                {installing || tunnel.installing ? t("Downloading…") : t("Download cloudflared")}
              </button>
            </p>
            {tunnel.brew && (
              <>
                <p className="note">{t("Or install it with Homebrew (used first when both exist):")}</p>
                <pre className="code">brew install cloudflared</pre>
              </>
            )}
          </>
        ) : (
          <>
            <p className="rowx">
              <span className="lamp net" />
              <span>
                {t("Current mode:")}{" "}
                <b>{tunnel.mode === "named" ? t("subdomain on {domain}", { domain: tunnel.domain ?? "" }) : t("quick tunnel (trycloudflare.com)")}</b>
              </span>
            </p>
            <p className="note">
              {t("A quick tunnel works without an account, but its address is random and changes on every share. With your own domain on Cloudflare, each app gets a fixed subdomain.")}
            </p>
            <form
              className="rowx"
              style={{ alignItems: "flex-end" }}
              onSubmit={(e) => {
                e.preventDefault();
                void post({ domain });
              }}
            >
              <label className="field grow">
                {t("Domain on Cloudflare")}
                <input className="mono" value={domain} placeholder={t("yourdomain.com")} onChange={(e) => setDomain(e.target.value)} />
              </label>
              <button className="btn">{t("Save domain")}</button>
            </form>
            <div className="rowx">
              <span className="muted grow">
                {tunnel.loggedIn
                  ? t(isMac ? "✓ Cloudflare is connected on this Mac." : "✓ Cloudflare is connected on this computer.")
                  : tunnel.loginRunning
                    ? t("Waiting for authorization in the browser… pick the same domain as above.")
                    : t("Cloudflare is not connected. This button opens Cloudflare's authorization page in your browser.")}
              </span>
              {!tunnel.loggedIn &&
                (tunnel.loginRunning ? (
                  <button className="btn" onClick={() => post({ cancelLogin: true })}>
                    {t("Cancel")}
                  </button>
                ) : (
                  <button className="btn" onClick={() => post({ login: true })}>
                    {t("Connect Cloudflare")}
                  </button>
                ))}
            </div>
            {tunnel.loginRunning && tunnel.loginUrl && (
              <p className="note">
                {t("Opened in the wrong browser? Copy this link into the browser where you're signed in to Cloudflare:")}{" "}
                <button type="button" className="btn sm" onClick={() => copyLoginUrl(tunnel.loginUrl!)}>
                  <Icon name={copied ? "check" : "copy"} size={12} /> {copied ? t("Copied") : t("Copy link")}
                </button>
              </p>
            )}
            {tunnel.mode === "named" && <DnsRecords />}
          </>
        )}
        {error && <p className="err">{error}</p>}
      </div>
    </Dialog>
  );
}

interface DnsEntry {
  host: string;
  appId: string | null;
  appName: string | null;
  shared: boolean;
}

/** The tunnel's DNS records on Cloudflare, each deletable. */
function DnsRecords() {
  const [data, setData] = useState<{ zone: string; records: DnsEntry[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ zone: string; records: DnsEntry[] }>("/api/tunnel/dns").then(setData, (err) => setError(err.message));
  }, []);

  async function remove(host: string) {
    setBusy(host);
    setError(null);
    try {
      setData(await api("/api/tunnel/dns", "DELETE", { host }));
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  }

  return (
    <div className="dns">
      <div className="cap">{t("DNS records")}</div>
      <p className="note">{t("Created on the first share of each subdomain. Delete the ones you no longer use; sharing again creates them anew.")}</p>
      {!data && !error && <p className="muted">{t("Loading…")}</p>}
      {data && data.records.length === 0 && <p className="muted">{t("No DNS records yet.")}</p>}
      {data && data.records.length > 0 && (
        <ul className="dns-list">
          {data.records.map((r) => (
            <li key={r.host} className="rowx">
              <span className="grow">
                <span className="mono">{r.host}</span>
                <br />
                <span className="muted" style={{ fontSize: 12 }}>
                  {r.appName ? (r.shared ? t("{name} · online", { name: r.appName }) : r.appName) : t("Not used by any app")}
                </span>
              </span>
              {confirm === r.host ? (
                <>
                  <button className="btn sm" disabled={busy !== null} onClick={() => setConfirm(null)}>
                    {t("Cancel")}
                  </button>
                  <button className="btn sm danger" disabled={busy !== null} onClick={() => void remove(r.host)}>
                    {busy === r.host ? t("Deleting…") : r.shared ? t("Stop sharing & delete") : t("Delete")}
                  </button>
                </>
              ) : (
                <button
                  className="ib"
                  aria-label={t("Delete DNS record {host}", { host: r.host })}
                  title={t("Delete DNS record")}
                  disabled={busy !== null}
                  onClick={() => setConfirm(r.host)}
                >
                  <Icon name="trash" size={14} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <p className="err">{error}</p>}
    </div>
  );
}

/* ───────── Share access (protected share) ───────── */

/** Four lowercase letters/digits, e.g. "7f3k", for a subdomain that is hard to guess. */
function randomEnding() {
  const abc = "abcdefghijkmnpqrstuvwxyz23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => abc[b % abc.length]).join("");
}

const DURATION_LABEL: Record<ShareDuration, Key> = { "24h": "24 hours", "7d": "7 days", none: "No time limit" };

function AccessPanel({ app, live, toast, refresh }: { app: App; live?: boolean; toast: (kind: ToastData["kind"], text: string) => void; refresh: () => void }) {
  const access = app.access ?? { protected: true, hasPassword: false, duration: "7d" as const, expiresAt: null, token: null };
  const [busy, setBusy] = useState(false);
  const [pw, setPw] = useState<string | null>(null);
  const [who, setWho] = useState<string | null>(null);
  // Folded by default so the Internet card stays about as tall as its neighbours; remembered per browser.
  const [open, setOpen] = useState(() => store.get("lam.accOpen") === "1");
  const toggleOpen = () =>
    setOpen((o) => {
      store.set("lam.accOpen", o ? "0" : "1");
      return !o;
    });

  useEffect(() => {
    setPw(null);
    setWho(null);
  }, [app.id]);

  async function save(patch: Record<string, unknown>, done?: string) {
    setBusy(true);
    try {
      await api(`/api/apps/${app.id}/access`, "POST", patch);
      if (done) toast("ok", done);
      refresh();
      return true;
    } catch (err: any) {
      toast("err", err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const ends =
    access.expiresAt === null
      ? t("No time limit")
      : t("Ends {when}", { when: fmtDate(new Date(access.expiresAt), { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) });

  return (
    <div className="acc">
      <label className="check">
        <input type="checkbox" checked={access.protected} disabled={busy} onChange={(e) => void save({ protected: e.target.checked })} />
        <span className={`ck ${access.protected ? "on" : ""}`}>
          <Icon name="check" size={12} />
        </span>
        <span>
          <b>{access.protected ? t("Protected") : t("Public")}</b>
          <span className="note">
            {access.protected
              ? t("Only the private link opens it. Anyone it is forwarded to gets in too.")
              : t("Anyone who has the address can open it.")}
          </span>
        </span>
      </label>

      <button type="button" className={`acc-fold ${open ? "on" : ""}`} onClick={toggleOpen} aria-expanded={open} aria-controls={`acc-${app.id}`}>
        <b>{t("Share settings")}</b>
        {!open && (
          <span className="grow ell note">
            {[live ? ends : t(DURATION_LABEL[access.duration]), access.protected && (access.hasPassword ? t("Password on") : t("No password"))]
              .filter(Boolean)
              .join(" · ")}
          </span>
        )}
        <Icon name="chev" size={14} />
      </button>

      {open && (
      <div className="acc-body" id={`acc-${app.id}`}>
      <div className="acc-row">
        <span className="grow">{live ? ends : t("Turns off after")}</span>
        <select
          className="inp sm"
          aria-label={live ? t("Extend from now") : t("Turns off after")}
          value={live ? "" : access.duration}
          disabled={busy}
          onChange={(e) => e.target.value && void save({ duration: e.target.value }, live ? t("Share extended. The link stays the same.") : undefined)}
        >
          {live && <option value="">{t("Extend…")}</option>}
          {(Object.keys(DURATION_LABEL) as ShareDuration[]).map((d) => (
            <option key={d} value={d}>
              {live && d !== "none" ? t("{time} from now", { time: t(DURATION_LABEL[d]) }) : t(DURATION_LABEL[d])}
            </option>
          ))}
        </select>
      </div>

      {access.protected && (
        <div className="acc-row">
          {pw === null ? (
            <>
              <span className="grow">{access.hasPassword ? t("Password on") : t("No password")}</span>
              <button className="btn sm" disabled={busy} onClick={() => setPw("")}>
                {access.hasPassword ? t("Change") : t("Add password")}
              </button>
              {access.hasPassword && (
                <button className="btn sm" disabled={busy} onClick={() => void save({ password: "" }, t("Password removed"))}>
                  {t("Remove")}
                </button>
              )}
            </>
          ) : (
            <form
              className="acc-row grow"
              onSubmit={async (e) => {
                e.preventDefault();
                if (await save({ password: pw }, t("Password saved. Visitors enter it once per browser."))) setPw(null);
              }}
            >
              <input
                className="inp sm grow"
                type="password"
                autoFocus
                autoComplete="new-password"
                placeholder={t("At least 4 characters")}
                value={pw}
                onChange={(e) => setPw(e.target.value)}
              />
              <button type="button" className="btn sm" onClick={() => setPw(null)}>
                {t("Cancel")}
              </button>
              <button className="btn sm" disabled={busy || pw.length < 4}>
                {t("Save")}
              </button>
            </form>
          )}
        </div>
      )}

      {access.protected && access.hasPassword && (
        <div className="acc-row">
          {who === null ? (
            <>
              <span className="grow">
                {access.sender === "" || (access.sender == null && !access.accountName) ? (
                  t("Sender name hidden")
                ) : (
                  <>
                    {t("Shared by")} <b>{access.sender || access.accountName}</b>
                  </>
                )}
              </span>
              <button className="btn sm" disabled={busy} onClick={() => setWho(access.sender || "")}>
                {t("Change")}
              </button>
            </>
          ) : (
            <form
              className="acc-row grow"
              style={{ flexWrap: "wrap" }}
              onSubmit={async (e) => {
                e.preventDefault();
                if (await save({ sender: who.trim() ? who : null }, t("Sender name saved"))) setWho(null);
              }}
            >
              <input
                className="inp sm grow"
                style={{ flexBasis: "100%" }}
                autoFocus
                maxLength={60}
                aria-label={t("Sender name")}
                placeholder={access.accountName ?? t("Your name or team")}
                value={who}
                onChange={(e) => setWho(e.target.value)}
              />
              <button type="button" className="btn sm" onClick={() => setWho(null)}>
                {t("Cancel")}
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={async () => {
                  if (await save({ sender: "" }, t("Sender name hidden"))) setWho(null);
                }}
              >
                {t("Hide")}
              </button>
              <button className="btn sm" disabled={busy}>
                {t("Save")}
              </button>
            </form>
          )}
        </div>
      )}

      {access.protected && (
        <div className="acc-row">
          <span className="grow">{t("Gate page language")}</span>
          <select
            className="inp sm"
            aria-label={t("Gate page language")}
            value={access.lang ?? getLocale()}
            disabled={busy}
            onChange={(e) => void save({ lang: e.target.value })}
          >
            <option value="id" lang="id">Indonesia</option>
            <option value="en" lang="en">English</option>
          </select>
        </div>
      )}

      {live && access.protected && (
        <div className="acc-row">
          <span className="grow note">{t("Revoking makes the current link stop working right away.")}</span>
          <button
            className="btn sm danger"
            disabled={busy}
            onClick={() => {
              if (confirm(t("Revoke this link? Everyone who has it loses access. You get a new link to send.")))
                void save({ revoke: true }, t("Link revoked. Copy the new one."));
            }}
          >
            {t("Revoke link")}
          </button>
        </div>
      )}

      {app.kind === "static" && <IgnoreRow app={app} toast={toast} refresh={refresh} />}
      </div>
      )}
    </div>
  );
}

/* ───────── .palkaignore ───────── */

/** What never leaves the Mac, and the button that creates or opens .palkaignore. */
function IgnoreRow({ app, toast, refresh }: { app: App; toast: (kind: ToastData["kind"], text: string) => void; refresh: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="acc-row ign">
      <span className="grow note">
        {tx("{env}, {git}, private keys, database dumps and backups are never sent. Add your own in {file}.", {
          env: <span className="mono">.env</span>,
          git: <span className="mono">.git</span>,
          file: <span className="mono">.palkaignore</span>,
        })}
      </span>
      <button
        className="btn sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await api(`/api/apps/${app.id}/palkaignore`, "POST", { lang: getLocale() });
            if (!app.palkaignore) toast("ok", t(".palkaignore created in the project folder"));
            refresh();
          } catch (err: any) {
            toast("err", err.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {app.palkaignore ? t("Open .palkaignore") : t("Create .palkaignore")}
      </button>
    </div>
  );
}

/* ───────── Share confirm ───────── */

function ShareDialog({ app, onClose, onConfirm }: { app: App; onClose: () => void; onConfirm: (remember: boolean) => void }) {
  const [remember, setRemember] = useState(false);
  return (
    <Dialog label={t("Open {name} to the internet?", { name: app.name })} width={440} onClose={onClose}>
      <div className="dlg-body" role="alertdialog">
        <div className="sharehead">
          <span className="tile">
            <Icon name="globe" size={18} />
          </span>
          <div>
            <h1>{t("Open {name} to the internet?", { name: app.name })}</h1>
            <p>
              {app.access?.protected === false
                ? t("Anyone with the link can open this app while the share is on. The link changes every time the share restarts.")
                : app.access?.duration === "none"
                  ? t("Only people with the private link can open it, and anyone they forward it to. The share stays on until you turn it off.")
                  : t("Only people with the private link can open it, and anyone they forward it to. The share turns off on its own after {time}.", {
                      time: t(DURATION_LABEL[app.access?.duration ?? "7d"]),
                    })}
            </p>
          </div>
        </div>
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span className={`ck ${remember ? "on" : ""}`}>
            <Icon name="check" size={12} />
          </span>
          {t("Don't ask again for this app")}
        </label>
      </div>
      <div className="dlg-foot">
        <button className="btn sp" onClick={onClose}>
          {t("Cancel")}
        </button>
        <button className="btn net" autoFocus onClick={() => onConfirm(remember)}>
          {t("Open to the internet")}
        </button>
      </div>
    </Dialog>
  );
}

/* ───────── Shortcuts ───────── */

const SHORTCUTS: [Key, string[]][] = [
  ["Search & run commands", [MOD, "K"]],
  ["Select app", ["↑", "↓"]],
  ["Start / stop", ["S"]],
  ["Restart", ["R"]],
  ["Open in browser", ["O"]],
  ["View logs", ["L"]],
  ["Deploy tab", ["P"]],
  ["Open in editor", ["E"]],
  ["Open terminal", ["T"]],
  ["Add app", ["N"]],
  ["These shortcuts", ["?"]],
];

/* ───────── PATH for apps ───────── */

interface EnvInfo {
  source: "manual" | "shell" | "launchd";
  delimiter?: string;
  path: string[];
  shell: string;
  shellPath: string | null;
  manual: string | null;
  checkedAt: string | null;
  error: string | null;
  refreshing: boolean;
  tools: Record<string, string | null>;
}

const PATH_SOURCE: Record<EnvInfo["source"], Key> = {
  manual: "typed in below",
  shell: isMac ? "from your login shell" : "from Windows Registry",
  launchd: isMac ? "launchd default (the login shell did not answer)" : "System default (could not read user PATH)",
};

function PathDialog({ onClose }: { onClose: () => void }) {
  const [env, setEnv] = useState<EnvInfo | null>(null);
  const [manual, setManual] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<EnvInfo>("/api/env").then(
      (info) => {
        setEnv(info);
        setManual(info.manual ?? "");
        setEditing(Boolean(info.manual));
      },
      (err) => setError(err.message),
    );
  }, []);

  async function post(data: object) {
    setBusy(true);
    setError(null);
    try {
      const info = await api<EnvInfo>("/api/env", "POST", data);
      setEnv(info);
      setManual(info.manual ?? "");
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog label={t("PATH for apps")} width={620} onClose={onClose}>
      <DialogHead title={t("PATH for apps")} sub={t("Where Palka looks for node, npm, bun and the other commands your apps run.")} onClose={onClose} />
      <div className="dlg-body">
        {!env && !error && <p className="muted">{t("Loading…")}</p>}
        {env && (
          <>
            <p className="rowx">
              <span className="grow">
                {t("Source:")} <b>{t(PATH_SOURCE[env.source])}</b>
                {env.checkedAt && (
                  <span className="muted" style={{ fontSize: 12 }}>
                    {" · "}
                    {t("{shell} checked {time}", { shell: env.shell, time: new Date(env.checkedAt).toLocaleString() })}
                  </span>
                )}
              </span>
              <button className="btn sm" disabled={busy || env.refreshing} onClick={() => void post({ refresh: true })}>
                {busy || env.refreshing ? t("Checking…") : t(isMac ? "Read again from the shell" : "Read again from Registry")}
              </button>
            </p>
            {env.error && <p className="err">{t("The login shell did not answer: {error}", { error: env.error })}</p>}
            <div className="cap">{t("Commands found")}</div>
            <ul className="env-tools">
              {Object.entries(env.tools).map(([tool, where]) => (
                <li key={tool}>
                  <span className="mono">{tool}</span>
                  <span className={`mono ${where ? "" : "muted"}`}>{where ?? t("not found")}</span>
                </li>
              ))}
            </ul>
            <div className="cap">{t("Folders, in order")}</div>
            <pre className="code env-path">{env.path.join("\n")}</pre>
            <p className="note">{t("Apps that are already running keep the PATH they started with. Restart them to use a new one.")}</p>
            {editing ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void post({ manual: manual.trim() || null });
                }}
              >
                <label className="field">
                  {t(env.delimiter === ";" || !isMac ? "Your own PATH (folders separated by ;)" : "Your own PATH (folders separated by :)")}
                  <textarea className="mono" rows={3} value={manual} onChange={(e) => setManual(e.target.value)} placeholder={env.shellPath ?? ""} />
                </label>
                <p className="rowx">
                  <button type="submit" className="btn pri" disabled={busy}>
                    {t("Save")}
                  </button>
                  {env.manual && (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => {
                        setEditing(false);
                        void post({ manual: null });
                      }}
                    >
                      {t(isMac ? "Use the login shell again" : "Use Registry PATH again")}
                    </button>
                  )}
                </p>
              </form>
            ) : (
              <p>
                <button className="btn sm" onClick={() => setEditing(true)}>
                  {t("Set PATH by hand…")}
                </button>
              </p>
            )}
          </>
        )}
        {error && <p className="err">{error}</p>}
      </div>
    </Dialog>
  );
}

function UpdateDialog({
  info,
  active,
  onChange,
  onClose,
}: {
  info: UpdateInfo | null;
  /** Apps starting or running now: "Later" waits for these to stop. */
  active: number;
  onChange: (u: UpdateInfo) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const install = info?.install ?? null;
  const running = updateRunning(install);

  async function post(data: object) {
    setBusy(true);
    setError(null);
    try {
      onChange(await api<UpdateInfo>("/api/update", "POST", data));
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog label={t("Updates")} width={560} onClose={onClose}>
      <DialogHead title={t("Updates")} sub={info ? t("You have Palka {version}.", { version: info.version }) : undefined} onClose={onClose} />
      <div className="dlg-body">
        {!info && <p className="muted">{t("Loading…")}</p>}
        {info && (
          <>
            <p className="rowx">
              <span className="grow">
                {info.available && info.latest ? (
                  <b>{t("Palka {version} is available.", { version: info.latest.version })}</b>
                ) : info.latest && !info.error ? (
                  t("Palka is up to date.")
                ) : (
                  <span className="muted">{t("Not checked yet.")}</span>
                )}
                {info.lastCheck && (
                  <span className="muted" style={{ fontSize: 12 }}>
                    {" · "}
                    {t("checked {time}", { time: new Date(info.lastCheck).toLocaleString() })}
                  </span>
                )}
              </span>
              <button className="btn sm" disabled={busy || info.checking || running} onClick={() => void post({ action: "check" })}>
                {busy || info.checking ? t("Checking…") : t("Check now")}
              </button>
            </p>
            {info.error && <p className="err">{info.error}</p>}
            {info.available && info.latest?.notes && (
              <>
                <div className="cap">{t("What's new")}</div>
                <pre className="code upd-notes">{info.latest.notes}</pre>
              </>
            )}
            {install && (running || install.to !== info.version || install.phase !== "done" || !!install.shares?.length) && (
              <div className={`upd-state ${install.phase}`} role="status">
                <b>
                  {install.to ? `${install.from} → ${install.to}: ` : ""}
                  {t(UPDATE_PHASE[install.phase])}
                </b>
                {install.error && <p className="err">{install.error}</p>}
                {!running && !!install.restarted?.length && <p>{t("Started again: {list}", { list: install.restarted.join(", ") })}</p>}
                {!running && !!install.failed?.length && <p className="err">{t("Did not start: {list}", { list: install.failed.join(", ") })}</p>}
                {!running &&
                  install.shares?.map((s) =>
                    s.status === "failed" ? (
                      <p key={s.name} className="err">
                        {t("The online preview of {name} did not come back. Share it again from the app.", { name: s.name })}
                      </p>
                    ) : s.before && s.before !== s.after ? (
                      <p key={s.name}>
                        {t("{name} is online at a new address:", { name: s.name })}{" "}
                        <a href={s.after} target="_blank" rel="noreferrer" className="mono">
                          {s.after}
                        </a>{" "}
                        <span className="muted">{t("(was {url})", { url: s.before })}</span>
                      </p>
                    ) : (
                      <p key={s.name}>{t("{name} is online again at the same address.", { name: s.name })}</p>
                    ),
                  )}
              </div>
            )}
            {info.available && info.latest && (
              info.supported ? (
                <>
                  <p className="note">
                    {t("Installing restarts the daemon. Running apps and online previews are started again; a quick-tunnel preview gets a new address.")}
                  </p>
                  {info.later && !running ? (
                    <>
                      <p className="upd-state" role="status">
                        {t("Palka {version} will be installed as soon as no app is running (waiting since {time}).", {
                          version: info.later.version,
                          time: new Date(info.later.since).toLocaleString(),
                        })}
                      </p>
                      <p className="rowx">
                        <button className="btn pri" disabled={busy} onClick={() => void post({ action: "install" })}>
                          {t("Install now")}
                        </button>
                        <button className="btn" disabled={busy} onClick={() => void post({ action: "cancelLater" })}>
                          {t("Don't wait")}
                        </button>
                      </p>
                    </>
                  ) : (
                    <p className="rowx">
                      <button className="btn pri" disabled={busy || running} onClick={() => void post({ action: "install" })}>
                        {running ? t("Updating…") : t("Install Palka {version}", { version: info.latest.version })}
                      </button>
                      {!running && active > 0 && (
                        <button
                          className="btn"
                          disabled={busy}
                          title={t("Installs by itself once the last app stops.")}
                          onClick={() => void post({ action: "install", when: "later" })}
                        >
                          {t("Later, when no app runs")}
                        </button>
                      )}
                      <span className="muted" style={{ fontSize: 12 }}>
                        {t("or in Terminal:")} <code className="mono">palka self-update</code>
                      </span>
                    </p>
                  )}
                </>
              ) : (
                <p className="note">{t("This copy runs from source, so it does not update itself. Use git pull.")}</p>
              )
            )}
            <label className="rowx upd-toggle">
              <span className="grow">{t("Check for updates once a day")}</span>
              <button
                className={`sw ${info.enabled ? "on" : ""}`}
                role="switch"
                aria-checked={info.enabled}
                aria-label={t("Check for updates once a day")}
                disabled={busy}
                onClick={() => void post({ enabled: !info.enabled })}
              />
            </label>
            <p className="note">{t("Palka only looks for a new version. Nothing is installed until you choose to.")}</p>
          </>
        )}
        {error && <p className="err">{error}</p>}
      </div>
    </Dialog>
  );
}

function KeysDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog label={t("Keyboard shortcuts")} width={520} onClose={onClose}>
      <DialogHead title={t("Keyboard shortcuts")} onClose={onClose} />
      <div className="dlg-body">
        <div className="keys">
          {SHORTCUTS.map(([label, keys]) => (
            <div key={label}>
              {t(label)}
              <span>
                {keys.map((k) => (
                  <kbd className="kbd" key={k}>
                    {k}
                  </kbd>
                ))}
              </span>
            </div>
          ))}
        </div>
      </div>
    </Dialog>
  );
}

/* ───────── Command palette ───────── */

interface PalItem {
  key: string;
  section: string;
  icon: ReactNode;
  label: ReactNode;
  sub?: ReactNode;
  hint?: ReactNode;
  run: () => void;
}

function highlight(text: string, q: string): ReactNode {
  const at = q ? text.toLowerCase().indexOf(q) : -1;
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <span className="hl">{text.slice(at, at + q.length)}</span>
      {text.slice(at + q.length)}
    </>
  );
}

function Palette(props: { build: (q: string) => PalItem[]; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const items = props.build(query.trim().toLowerCase());
  const active = Math.min(index, Math.max(0, items.length - 1));
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current?.querySelector(".it.on")?.scrollIntoView({ block: "nearest" });
  }, [active, query]);

  function run(item?: PalItem) {
    if (!item) return;
    props.onClose();
    item.run();
  }

  let section = "";
  return (
    <Dialog label={t("Command palette")} width={620} top onClose={props.onClose}>
      <div className="pal-search">
        <Icon name="search" size={18} />
        <input
          autoFocus
          value={query}
          placeholder={t("Search apps or run a command…")}
          aria-label={t("Search apps or commands")}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setIndex((active + 1) % Math.max(1, items.length));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIndex((active - 1 + items.length) % Math.max(1, items.length));
            } else if (e.key === "Enter") {
              e.preventDefault();
              run(items[active]);
            }
          }}
        />
        <kbd className="kbd">esc</kbd>
      </div>
      <div className="pal-list" ref={listRef} role="listbox">
        {items.length === 0 && <div className="pal-none">{t("No results for “{q}”.", { q: query })}</div>}
        {items.map((item, i) => {
          const head = item.section !== section ? (section = item.section) : null;
          return (
            <div key={item.key}>
              {head && <div className="cap">{head}</div>}
              <button
                className={`it ${i === active ? "on" : ""}`}
                role="option"
                aria-selected={i === active}
                onMouseMove={() => i !== active && setIndex(i)}
                onClick={() => run(item)}
              >
                {item.icon}
                <span className="grow">
                  <span className="ell" style={{ display: "block" }}>
                    {item.label}
                  </span>
                  {item.sub && <span className="sub">{item.sub}</span>}
                </span>
                {(item.hint || i === active) && <span className="r">{i === active ? <kbd className="kbd">↵</kbd> : item.hint}</span>}
              </button>
            </div>
          );
        })}
      </div>
      <div className="pal-foot">
        <span>
          <kbd className="kbd">↑</kbd> <kbd className="kbd">↓</kbd> {t("select")}
        </span>
        <span>
          <kbd className="kbd">↵</kbd> {t("run")}
        </span>
        <span>
          <kbd className="kbd">esc</kbd> {t("close")}
        </span>
        <span className="mono">{t("{n} results", { n: items.length })}</span>
      </div>
    </Dialog>
  );
}

/* ───────── Logs ───────── */

type Level = "INFO" | "WARN" | "ERROR" | "LAM";
interface Line {
  k: number;
  t: number;
  text: string;
  lv: Level;
}

function levelOf(text: string): Level {
  if (text.startsWith("[manager]") || text.startsWith("[deploy]")) return "LAM";
  if (/\b(error|exception|failed|gagal|EADDRINUSE|ENOENT|unhandled)\b/i.test(text)) return "ERROR";
  if (/\b(warn|warning|deprecated)\b/i.test(text)) return "WARN";
  return "INFO";
}

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

function Logs({ app, toast }: { app: App; toast: (kind: ToastData["kind"], text: string) => void }) {
  const [lines, setLines] = useState<Line[]>([]);
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState<"all" | "WARN" | "ERROR">("all");
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setLines([]);
    let seq = 0;
    let buffer: Line[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const source = new EventSource(`/api/apps/${app.id}/logs`);
    source.onmessage = (e) => {
      const line = JSON.parse(e.data) as { t: number; text: string };
      buffer.push({ ...line, k: seq++, lv: levelOf(line.text) });
      timer ??= setTimeout(() => {
        timer = undefined;
        const add = buffer;
        buffer = [];
        setLines((prev) => [...prev, ...add].slice(-2000));
      }, 60);
    };
    return () => {
      source.close();
      clearTimeout(timer);
    };
  }, [app.id]);

  const q = query.trim().toLowerCase();
  const shown = lines.filter((l) => (level === "all" || l.lv === level) && (!q || l.text.toLowerCase().includes(q)));

  useLayoutEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown.length, follow]);

  const count = (lv: Level) => lines.filter((l) => l.lv === lv).length;
  const chips: ["all" | "WARN" | "ERROR", string][] = [
    ["all", t("All")],
    ["WARN", `Warn ${count("WARN")}`],
    ["ERROR", `Error ${count("ERROR")}`],
  ];

  return (
    <div className="logbox">
      <div className="logbar">
        <Icon name="search" size={14} />
        <input value={query} placeholder={t("Filter logs…")} aria-label={t("Filter logs")} onChange={(e) => setQuery(e.target.value)} />
        {chips.map(([value, label]) => (
          <button key={value} className={`lv ${level === value ? "on" : ""}`} onClick={() => setLevel(value)}>
            {label}
          </button>
        ))}
        <button
          className="follow"
          title={follow ? t("Following the newest lines") : t("Click to jump back to the newest lines")}
          onClick={() => {
            setFollow(true);
            if (box.current) box.current.scrollTop = box.current.scrollHeight;
          }}
        >
          <span className={`lamp ${follow ? "running" : "stopped"}`} />
          <span className="only-desk">{follow ? t("following") : t("paused")}</span>
        </button>
        <button
          className="ib"
          title={t("Copy logs")}
          aria-label={t("Copy logs")}
          onClick={() =>
            navigator.clipboard.writeText(shown.map((l) => `${clock(l.t)} ${l.text}`).join("\n")).then(
              () => toast("ok", t("Logs copied")),
              () => toast("err", t("Could not copy to the clipboard")),
            )
          }
        >
          <Icon name="copy" size={14} />
        </button>
        <button className="ib" title={t("Clear log view")} aria-label={t("Clear log view")} onClick={() => setLines([])}>
          <Icon name="trash" size={14} />
        </button>
      </div>
      <div
        className="loglines"
        ref={box}
        tabIndex={0}
        aria-label={`Log ${app.name}`}
        onScroll={(e) => {
          const el = e.currentTarget;
          const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          if (atEnd !== follow) setFollow(atEnd);
        }}
      >
        {shown.length === 0 ? (
          <div className="logempty">
            {lines.length === 0 ? t("No logs yet. Press Start to run the app.") : t("No lines match the filter.")}
          </div>
        ) : (
          shown.map((l) => (
            <div key={l.k} className={`ll ${l.lv}`}>
              <time>{clock(l.t)}</time>
              <i>{l.lv}</i>
              <span>{l.text}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/* ───────── Settings tab ───────── */

function Settings(props: {
  app: App;
  tunnel: TunnelInfo | null;
  onSaved: () => void;
  onDelete: () => void;
  toast: (kind: ToastData["kind"], text: string) => void;
}) {
  const { app } = props;
  const [name, setName] = useState(app.name);
  const [subdomain, setSubdomain] = useState(app.subdomain ?? "");
  const [port, setPort] = useState(String(app.port));
  const [script, setScript] = useState(app.script ?? "");
  const [command, setCommand] = useState(app.command ?? "");
  const [group, setGroup] = useState(app.group ?? "");
  const [autostart, setAutostart] = useState(Boolean(app.autostart));
  const [scripts, setScripts] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (app.kind !== "node") return;
    api<Detection>("/api/detect", "POST", { path: app.path }).then(
      (d) => setScripts(Object.keys(d.scripts)),
      () => {},
    );
  }, [app.id]);

  const [dnsBusy, setDnsBusy] = useState(false);
  const [dnsConfirm, setDnsConfirm] = useState(false);
  async function deleteDns(host: string) {
    setDnsBusy(true);
    setError(null);
    try {
      await api("/api/tunnel/dns", "DELETE", { host });
      props.toast("ok", t("DNS record {host} deleted", { host }));
      props.onSaved();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setDnsBusy(false);
      setDnsConfirm(false);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ warning?: Msg }>(`/api/apps/${app.id}`, "PATCH", { name, port: Number(port), script, command, group, subdomain, autostart });
      if (res.warning) props.toast("err", tm(res.warning));
      else props.toast("ok", t("Settings saved"));
      props.onSaved();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="grid">
        <label className="field">
          {t("Name")}
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="field">
          Port
          <input className="mono" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} />
        </label>
        {app.kind === "node" && (
          <label className="field">
            Script
            {scripts.length > 0 ? (
              <select value={script} onChange={(e) => setScript(e.target.value)}>
                {!scripts.includes(script) && <option>{script}</option>}
                {scripts.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            ) : (
              <input className="mono" value={script} onChange={(e) => setScript(e.target.value)} />
            )}
          </label>
        )}
        <GroupInput value={group} onChange={setGroup} />
      </div>
      {app.kind === "node" && (
        <label className="field">
          {t("Custom command (optional, replaces the script)")}
          <input className="mono" value={command} placeholder={t("e.g. bun run dev --port {port}")} onChange={(e) => setCommand(e.target.value)} />
        </label>
      )}
      <label className="field">
        {t("Internet subdomain")}
        <span className="acc-row">
          <input
            className="mono grow"
            value={subdomain}
            placeholder={app.id}
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => setSubdomain(e.target.value.toLowerCase())}
          />
          <button
            type="button"
            className="btn sm"
            title={t("Adds a random ending so the address is hard to guess")}
            onClick={() => setSubdomain(`${(subdomain.trim() || app.id).replace(/-[a-z0-9]{4}$/, "")}-${randomEnding()}`)}
          >
            {t("Random ending")}
          </button>
        </span>
        <span className="note">
          {props.tunnel?.mode === "named" && props.tunnel.domain
            ? tx("Shared at {host}. Leave empty to use the app ID.", {
                host: <b className="mono">{`${subdomain.trim() || app.id}.${props.tunnel.domain}`}</b>,
              })
            : t("Used once a Cloudflare domain is set in Online preview. Leave empty to use the app ID.")}
        </span>
      </label>
      {app.dnsRecord && app.publicHost && (
        <div className="rowx">
          <span className="note grow">
            {tx("{host} has a DNS record on Cloudflare. Delete it if this app won't be published there again.", {
              host: <b className="mono">{app.publicHost}</b>,
            })}
          </span>
          {dnsConfirm ? (
            <>
              <button type="button" className="btn sm" disabled={dnsBusy} onClick={() => setDnsConfirm(false)}>
                {t("Cancel")}
              </button>
              <button type="button" className="btn sm danger" disabled={dnsBusy} onClick={() => void deleteDns(app.publicHost!)}>
                {dnsBusy ? t("Deleting…") : app.share ? t("Stop sharing & delete") : t("Delete")}
              </button>
            </>
          ) : (
            <button type="button" className="btn sm" onClick={() => setDnsConfirm(true)}>
              <Icon name="trash" size={12} /> {t("Delete DNS record")}
            </button>
          )}
        </div>
      )}
      <label className="check">
        <input type="checkbox" checked={autostart} onChange={(e) => setAutostart(e.target.checked)} />
        <span className={`ck ${autostart ? "on" : ""}`}>
          <Icon name="check" size={12} />
        </span>
        {t("Start automatically when Palka launches")}
      </label>
      {error && <p className="err">{error}</p>}
      <div className="rowx">
        <button className="btn pri" disabled={busy}>
          {t("Save")}
        </button>
        <span className="note">{t("Changes apply on the next start.")}</span>
      </div>
      <div className="danger-zone">
        <span className="grow muted">{t("Remove the app from the list. The project folder is not touched.")}</span>
        <button type="button" className="btn danger" onClick={props.onDelete}>
          <Icon name="trash" /> {t("Remove app")}
        </button>
      </div>
    </form>
  );
}

/* ───────── Deploy ───────── */

type Protocol = "sftp" | "ftps" | "ftp";

interface ServerView {
  id: string;
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  user: string;
  auth: "password" | "key";
  keyPath?: string;
  fingerprint?: string;
  trustCert?: boolean;
  hasPassword: boolean;
}

interface BuildInfo {
  supported: boolean;
  reason?: Msg;
  framework?: string;
  script: string | null;
  outputDir: string;
  command?: string;
}

interface HistoryEntry {
  id: string;
  at: string;
  status: "ok" | "failed" | "cancelled";
  uploaded: number;
  deleted: number;
  bytes: number;
  durationMs: number;
  remaining?: number;
  error?: Msg | string;
  verify?: { ok: boolean; status?: number; matches?: boolean; asset?: { path: string; status: number }; message?: Msg | string };
  restoredFrom?: string;
}

interface TargetView {
  id: string;
  name: string;
  serverId: string;
  remoteDir: string;
  siteUrl?: string;
  buildScript?: string | null;
  outputDir?: string;
  exclude?: string[];
  includeMaps?: boolean;
  isDefault?: boolean;
  server: { id: string; name: string; protocol: Protocol; host: string; user: string } | null;
  history: HistoryEntry[];
  /** Snapshots kept on this Mac (newest first) and their real disk size. */
  snapshots: { ids: string[]; count: number; bytes: number };
  lastOk?: string;
  sourceChanged: boolean;
  build: BuildInfo;
}

interface DeployState {
  phase: DeployPhase;
  targetId?: string;
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  current?: string;
  startedAt?: number;
}

interface DeploySummary {
  targets: TargetView[];
  build: BuildInfo;
  output: { files: number; bytes: number; builtAt?: string } | null;
  envFiles: string[];
  state: DeployState;
}

interface Plan {
  id: string;
  targetId: string;
  outputDir: string;
  remoteDir: string;
  files: { path: string; size: number }[];
  added: string[];
  changed: string[];
  deleted: string[];
  uploadBytes: number;
  totalBytes: number;
  skipped: number;
  firstDeploy: boolean;
  folder: "empty" | "files" | "wordpress" | "app";
  folderCount: number;
  ack: "none" | "overwrite" | "type";
  publicVars: { name: string; masked: string; files: string[]; danger: boolean }[];
  findings: { kind: string; file: string; name?: string }[];
  blocked: string[];
  withheld?: string[];
  warnings: Msg[];
  restore?: { id: string; at: string };
}

interface Probe {
  ok: boolean;
  fingerprint?: string;
  home: string;
  dir: string;
  entries: { name: string; dir: boolean; size: number }[];
  kind: "empty" | "files" | "wordpress" | "app";
  /** Why this folder cannot be the destination: the filesystem root, or the home of the whole hosting account. */
  blocked: "root" | "account" | null;
}

const PROTO_LABEL: Record<Protocol, string> = { sftp: "SFTP", ftps: "FTPS", ftp: "FTP" };

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${fmtNum(n / 1024, n < 10240 ? 1 : 0)} KB`;
  return `${fmtNum(n / 1024 ** 2, 1)} MB`;
}

function fmtDur(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return t("{s}s", { s });
  return t("{m}m {s}s", { m: Math.floor(s / 60), s: pad(s % 60) });
}

function fmtWhen(iso: string): string {
  return fmtDate(new Date(iso), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function ago(iso?: string): string {
  if (!iso) return "";
  const m = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (m < 1) return t("just now");
  if (m < 60) return t("{n} min ago", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return t("{n} hours ago", { n: h });
  return t("{n} days ago", { n: Math.floor(h / 24) });
}

const PHASE_LABEL: Record<DeployPhase, Key | ""> = {
  idle: "",
  building: "Building…",
  checking: "Checking…",
  uploading: "Uploading…",
  verifying: "Verifying…",
};
const phaseLabel = (p: DeployPhase) => (PHASE_LABEL[p] ? t(PHASE_LABEL[p] as Key) : "");

function historyText(h: HistoryEntry): string {
  if (h.status === "cancelled") return t("Cancelled · {n} files had been uploaded", { n: h.uploaded });
  if (h.status === "failed") return t("Failed · {error}", { error: h.error ? tm(h.error) : t("see log") });
  const parts = [];
  if (h.restoredFrom) parts.push(t("Restored version of {when}", { when: fmtWhen(h.restoredFrom) }));
  if (h.uploaded) parts.push(t("{n} uploaded", { n: h.uploaded }));
  if (h.deleted) parts.push(t("{n} deleted", { n: h.deleted }));
  return parts.join(" · ") || t("No changes");
}

function DeployTab(props: {
  app: App;
  toast: (kind: ToastData["kind"], text: string) => void;
  copy: (text: string, what: string) => void;
  refresh: () => void;
  showLog: () => void;
}) {
  const { app, toast } = props;
  const [sum, setSum] = useState<DeploySummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [setup, setSetup] = useState<null | { target?: TargetView }>(null);
  const prevPhase = useRef<DeployPhase>("idle");

  const load = useCallback(async () => {
    try {
      const s = await api<DeploySummary>(`/api/apps/${app.id}/deploy`);
      setSum(s);
      setError(null);
      return s;
    } catch (err: any) {
      setError(err.message);
      return null;
    }
  }, [app.id]);

  useEffect(() => {
    setSum(null);
    setTargetId(null);
    void load();
  }, [app.id]);

  const phase = sum?.state.phase ?? "idle";
  const active = phase !== "idle" || planning;

  // Poll quickly while something runs, slowly otherwise (source-changed hint).
  useEffect(() => {
    const timer = setTimeout(() => void load(), active ? 700 : 8000);
    return () => clearTimeout(timer);
  }, [sum, active]);

  // A run that just ended: say how it went.
  useEffect(() => {
    if (!sum) return;
    const was = prevPhase.current;
    prevPhase.current = phase;
    if (phase !== "idle" || (was !== "uploading" && was !== "verifying")) return;
    props.refresh();
    const tg = sum.targets.find((x) => x.id === (sum.state.targetId ?? targetId)) ?? sum.targets.find((x) => x.history[0]);
    const h = tg?.history[0];
    if (!h) return;
    if (h.status === "ok") {
      const v = h.verify;
      toast("ok", t("Deploy to {name} finished", { name: tg!.name }) + (v ? " · " + (v.ok ? t("site verified") : t("verification failed, check the site")) : ""));
    } else if (h.status === "failed") toast("err", t("Deploy failed: {error}", { error: h.error ? tm(h.error) : t("see log") }));
    else toast("ok", t("Deploy cancelled"));
  }, [phase]);

  if (!sum) {
    return <div className="dp-empty">{error ? <p className="err">{error}</p> : <p className="muted">{t("Loading…")}</p>}</div>;
  }

  const targets = sum.targets;
  const target = targets.find((t) => t.id === targetId) ?? targets.find((t) => t.isDefault) ?? targets[0];
  const build = target?.build ?? sum.build;
  const state = sum.state;

  async function preview(direct: boolean, snapshotId?: string) {
    if (!target) return;
    setPlanning(true);
    setTimeout(() => void load(), 150);
    try {
      const p = await api<Plan>(`/api/apps/${app.id}/deploy/plan`, "POST", { targetId: target.id, build: true, snapshotId });
      const clean =
        !p.firstDeploy &&
        p.ack === "none" &&
        !p.findings.length &&
        !p.blocked.length &&
        !p.warnings.length &&
        !p.publicVars.some((v) => v.danger);
      if (direct && clean) {
        if (!p.added.length && !p.changed.length && !p.deleted.length) {
          toast("ok", t("Nothing changed since the last deploy"));
        } else await run(p, {});
      } else setPlan(p);
    } catch (err: any) {
      toast("err", err.message);
    } finally {
      setPlanning(false);
      void load();
    }
  }

  async function run(p: Plan, ack: { overwrite?: boolean; typed?: string; publicVars?: boolean }) {
    await api(`/api/apps/${app.id}/deploy/run`, "POST", { planId: p.id, ack });
    prevPhase.current = "uploading";
    setPlan(null);
    void load();
    props.refresh();
  }

  async function dropSnapshots(snapshotId?: string) {
    if (!target) return;
    try {
      const r = await api<{ summary: DeploySummary }>(`/api/apps/${app.id}/deploy/delete-snapshots`, "POST", { targetId: target.id, snapshotId });
      setSum(r.summary);
      toast("ok", snapshotId ? t("Snapshot deleted") : t("Snapshots deleted"));
    } catch (err: any) {
      toast("err", err.message);
    }
  }

  async function cancel() {
    try {
      await api(`/api/apps/${app.id}/deploy/cancel`, "POST");
    } catch (err: any) {
      toast("err", err.message);
    }
  }

  const dialogs = (
    <>
      {plan && target && (
        <DeployPreview
          plan={plan}
          target={target}
          onClose={() => setPlan(null)}
          onRun={(ack) => run(plan, ack)}
        />
      )}
      {setup && (
        <DeploySetup
          app={app}
          sum={sum}
          target={setup.target}
          onDropSnapshots={setup.target ? () => dropSnapshots() : undefined}
          onClose={() => setSetup(null)}
          toast={toast}
          onSaved={(s, id) => {
            setSum(s);
            setTargetId(id);
            setSetup(null);
            props.refresh();
          }}
        />
      )}
    </>
  );

  if (!sum.build.supported && !targets.length) {
    return (
      <div className="card dp-empty">
        <div className="cap">{t("Deploy unavailable")}</div>
        <p>{tm(sum.build.reason)}</p>
        <p className="note">{t("Deploy here uploads static files over SFTP/FTP. Apps that need a running Node server need other hosting (a VPS, Vercel, etc.).")}</p>
      </div>
    );
  }

  if (!target) {
    return (
      <>
        <div className="card dp-empty">
          <span className="dp-glyph">
            <Icon name="upload" size={20} />
          </span>
          <h3>{t("No deploy targets yet")}</h3>
          <p className="muted">
            {tx("Upload the build output {dir} to your hosting over SFTP or FTP. Only changed files are sent.", {
              dir: <span className="mono">{sum.build.outputDir === "." ? t("this folder") : `${sum.build.outputDir}/`}</span>,
            })}
          </p>
          {sum.envFiles.length > 0 && (
            <p className="note">
              <Icon name="lock" size={12} /> {t("{files} are not uploaded. Public variables (VITE_, NEXT_PUBLIC_, …) are shown before deploying.", { files: sum.envFiles.join(", ") })}
            </p>
          )}
          <button className="btn pri" onClick={() => setSetup({})}>
            <Icon name="plus" size={14} /> {t("Set up a deploy target")}
          </button>
        </div>
        {dialogs}
      </>
    );
  }

  const running = state.phase !== "idle" && state.targetId === target.id;
  const last = target.history[0];
  const pct = state.bytesTotal ? Math.round((state.bytesDone / state.bytesTotal) * 100) : state.total ? Math.round((state.done / state.total) * 100) : 0;
  const order: DeployPhase[] = ["building", "checking", "checking", "uploading", "verifying"];
  const at = running ? order.indexOf(state.phase) + (state.phase === "checking" ? 1 : 0) : -1;
  const failedAt = !running && last?.status === "failed" ? (last.uploaded || last.remaining ? 3 : 1) : -1;
  const steps: [string, string][] = [
    [t("1 · Build"), build.script ? build.command ?? `run ${build.script}` : t("no build")],
    [t("2 · Check"), t("secrets & .env")],
    [t("3 · Compare"), t("only what changed")],
    [t("4 · Upload"), running && state.phase === "uploading" ? `${state.done}/${state.total} · ${pct}%` : t("assets, then HTML")],
    [t("5 · Verify"), target.siteUrl ? t("live site") : t("skipped (no URL)")],
  ];

  return (
    <div className="dp">
      <div className="dp-bar">
        <div className="seg" role="group" aria-label={t("Deploy targets")}>
          {targets.map((t) => (
            <button key={t.id} className={t.id === target.id ? "on" : ""} aria-pressed={t.id === target.id} onClick={() => setTargetId(t.id)}>
              <span className={`lamp ${t.history[0]?.status === "failed" ? "crashed" : t.lastOk ? "running" : "stopped"}`} />
              {t.name}
            </button>
          ))}
        </div>
        <button className="ib line" title={t("Add target")} aria-label={t("Add target")} onClick={() => setSetup({})}>
          <Icon name="plus" size={14} />
        </button>
        <button className="ib line" title={t("Configure this target")} aria-label={t("Configure target {name}", { name: target.name })} onClick={() => setSetup({ target })}>
          <Icon name="sliders" size={14} />
        </button>
        <span className="grow" />
        {running ? (
          <button className="btn" onClick={cancel} disabled={state.phase !== "uploading"}>
            <Icon name="x" size={14} /> {t("Cancel deploy")}
          </button>
        ) : (
          <>
            <button className="btn" disabled={active || !build.supported} onClick={() => preview(false)}>
              <Icon name="eye" size={14} /> {t("Preview")}
            </button>
            <button className="btn pri" disabled={active || !build.supported} onClick={() => preview(true)}>
              <Icon name="upload" size={14} /> {planning ? phaseLabel(state.phase) || t("Preparing…") : t("Deploy to {name}", { name: target.name })}
            </button>
          </>
        )}
      </div>

      {!build.supported && <p className="err">{tm(build.reason)}</p>}

      <section className="card dp-flow">
        <div className="dp-ends">
          <div className="dp-end">
            <span className="dp-ico">
              <Icon name="laptop" size={16} />
            </span>
            <div className="ell">
              <div className="cap">{t(isMac ? "From this Mac" : "From this PC")}</div>
              <div className="mono dp-big">{build.outputDir === "." ? "./" : `${build.outputDir}/`}</div>
              <div className="dp-sub ell">
                {sum.output ? `${t("{n} files", { n: sum.output.files })} · ${fmtBytes(sum.output.bytes)}` : t("not built yet")}
                {build.script ? (
                  <>
                    {" · "}
                    {tx("output of {cmd}", { cmd: <span className="mono">{build.command}</span> })}
                  </>
                ) : (
                  ` · ${t("sent as is")}`
                )}
              </div>
            </div>
          </div>
          <div className="dp-arrow">
            <span className="tag">
              <Icon name="lock" size={10} />
              {target.server ? PROTO_LABEL[target.server.protocol] : "?"}
            </span>
            <svg width="100%" height="10" viewBox="0 0 112 10" preserveAspectRatio="none" fill="none" stroke="var(--faint)" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
              <path d="M1 5h104" strokeDasharray="2 5" vectorEffect="non-scaling-stroke" />
              <path d="M105 1.5l4.5 3.5-4.5 3.5" vectorEffect="non-scaling-stroke" />
            </svg>
          </div>
          <div className="dp-end">
            <span className="dp-ico">
              <Icon name="server" size={16} />
            </span>
            <div className="ell">
              <div className="cap">{t("To the server")}</div>
              <div className="mono dp-big ell ell-l" title={target.remoteDir}>{"\u200e" + target.remoteDir + "\u200e"}</div>
              <div className="dp-sub mono ell">{target.server ? `${target.server.user}@${target.server.host}` : t("server was removed")}</div>
            </div>
          </div>
        </div>
        {target.sourceChanged && !running && (
          <div className="dp-hint" role="status">
            <span className="lamp starting" />
            <b>{t("Source changed since the last deploy")}</b>
            <span className="grow" />
            <span className="mono muted">{ago(target.lastOk)}</span>
          </div>
        )}
      </section>

      <IgnoreRow app={app} toast={toast} refresh={props.refresh} />

      {target.siteUrl && (
        <section className={`card dp-live ${target.lastOk ? "on" : ""}`}>
          <div className="ell">
            <div className="cap">
              {target.lastOk ? t("Live") : t("Not deployed yet")} · {target.name}
            </div>
            <a className="mono ell" href={target.siteUrl} target="_blank" rel="noreferrer">
              {stripUrl(target.siteUrl)}
            </a>
          </div>
          <span className="mono muted">{ago(target.lastOk)}</span>
          <button className="btn sm" onClick={() => props.copy(target.siteUrl!, t("Site address"))}>
            <Icon name="copy" size={14} /> {t("Copy")}
          </button>
          <a className="btn sm" href={target.siteUrl} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}>
            {t("Open site")} <Icon name="ext" size={12} />
          </a>
        </section>
      )}

      <section className="card">
        <div className="dp-cardhead">
          <span className="cap">{running ? phaseLabel(state.phase) : t("What happens during a deploy")}</span>
          <span className="mono note">
            {running && state.current ? state.current : last ? t("last {dur}", { dur: fmtDur(last.durationMs) }) : ""}
          </span>
        </div>
        <div className="stps">
          {steps.map(([b, s], i) => {
            const cls = running ? (i < at ? "done" : i === at ? "run" : "wait") : i === failedAt ? "fail" : "";
            return (
              <div key={b} className={`stp ${cls}`} style={i === 3 && cls === "run" ? ({ "--p": `${pct}%` } as any) : undefined}>
                <i />
                <b>{b}</b>
                <span className="mono">{s}</span>
              </div>
            );
          })}
        </div>
        {!running && last?.status === "failed" && (
          <div className="dp-fail">
            <span className="err grow">
              {tm(last.error)}
              {last.remaining ? ` · ${t("{n} files not sent yet", { n: last.remaining })}` : ""}
            </span>
            <button className="btn sm" onClick={props.showLog}>
              {t("View logs")}
            </button>
            <button className="btn sm pri" disabled={active} onClick={() => preview(true)}>
              <Icon name="retry" size={14} /> {t("Resume")}
            </button>
          </div>
        )}
      </section>

      <section className="card dp-hist">
        <div className="dp-cardhead">
          <span className="cap">{t("History")} · {target.name}</span>
          <span className="note">
            {t("last 10 kept")}
            {target.snapshots.count > 0 &&
              " · " + t("{n} versions saved for undo, {size}", { n: target.snapshots.count, size: fmtBytes(target.snapshots.bytes) })}
          </span>
          {target.snapshots.count > 0 && (
            <button
              className="btn sm"
              disabled={running}
              title={t(isMac ? "Delete the saved versions of this target from this Mac" : "Delete the saved versions of this target from this PC")}
              onClick={() => {
                if (confirm(t("Delete the {n} saved versions of {name}? You can no longer restore them.", { n: target.snapshots.count, name: target.name }))) void dropSnapshots();
              }}
            >
              <Icon name="trash" size={12} /> {t("Delete")}
            </button>
          )}
        </div>
        {target.history.length === 0 ? (
          <p className="note" style={{ padding: "0 14px 12px" }}>
            {t("Never deployed. The first deploy always goes through the preview.")}
          </p>
        ) : (
          <div className="hr-rows">
          {target.history.map((h, i) => (
            <div key={h.id} className="hr">
              <span className="mono" style={i ? { color: "var(--muted)" } : undefined}>
                {fmtWhen(h.at)}
              </span>
              <span className="s" style={h.status === "failed" ? { color: "var(--crash)" } : undefined} title={tm(h.error)}>
                <span className={`lamp ${h.status === "ok" ? "running" : h.status === "failed" ? "crashed" : "stopped"}`} />
                <span className="ell">{historyText(h)}</span>
              </span>
              <span className="mono r">{h.bytes ? fmtBytes(h.bytes) : "—"}</span>
              <span className="mono r">{fmtDur(h.durationMs)}</span>
              <span className="r">
                {h.status === "ok" && h.verify ? (
                  <span className={`tag ${h.verify.ok ? "ok" : "bad"}`} title={tm(h.verify.message)}>
                    {h.verify.ok ? t("verified") : t("check site")}
                  </span>
                ) : h.status === "failed" ? (
                  <button className="btn sm" onClick={props.showLog}>
                    Log
                  </button>
                ) : null}
              </span>
              <span className="r">
                {i > 0 && h.status === "ok" && target.snapshots.ids.includes(h.id) && (
                  <button
                    className="btn sm"
                    disabled={active}
                    title={t("Restore this version")}
                    aria-label={t("Restore the version of {when}", { when: fmtWhen(h.at) })}
                    onClick={() => preview(false, h.id)}
                  >
                    <Icon name="retry" size={12} /> {t("Restore")}
                  </button>
                )}
              </span>
            </div>
          ))}
          </div>
        )}
      </section>
      {dialogs}
    </div>
  );
}

function FileGroup({ label, files, sizes, tone }: { label: string; files: string[]; sizes: Map<string, number>; tone: string }) {
  const [open, setOpen] = useState(files.length <= 8);
  if (!files.length) return null;
  const shown = open ? files.slice(0, 300) : [];
  return (
    <>
      <button className="fg" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="cap" style={{ color: tone }}>
          {label}
        </span>
        <span className="mono note">{files.length}</span>
        <span className="grow" />
        <span className="note">{open ? t("hide") : t("show")}</span>
      </button>
      {shown.map((f) => (
        <div key={f} className="fl">
          <span style={{ color: tone }}>{tone === "var(--crash)" ? "−" : tone === "var(--live)" ? "+" : "~"}</span>
          <span className="n">{f}</span>
          <span className="z">{sizes.has(f) ? fmtBytes(sizes.get(f)!) : ""}</span>
        </div>
      ))}
      {open && files.length > 300 && <div className="fl note">{t("…and {n} more", { n: files.length - 300 })}</div>}
    </>
  );
}

function DeployPreview(props: {
  plan: Plan;
  target: TargetView;
  onClose: () => void;
  onRun: (ack: { overwrite?: boolean; typed?: string; publicVars?: boolean }) => Promise<void>;
}) {
  const { plan, target } = props;
  const [overwrite, setOverwrite] = useState(false);
  const [typed, setTyped] = useState("");
  const [varsOk, setVarsOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sizes = useMemo(() => new Map(plan.files.map((f) => [f.path, f.size])), [plan]);
  const folder = plan.remoteDir.split("/").filter(Boolean).pop() ?? plan.remoteDir;
  const blocked = plan.findings.length > 0 || plan.blocked.length > 0;
  const dangerVars = plan.publicVars.some((v) => v.danger);
  const count = plan.added.length + plan.changed.length;
  const nothing = count === 0 && plan.deleted.length === 0;
  const ready =
    !blocked &&
    !nothing &&
    (!dangerVars || varsOk) &&
    (plan.ack !== "overwrite" || overwrite) &&
    (plan.ack !== "type" || typed.trim() === folder);

  async function go() {
    setBusy(true);
    setError(null);
    try {
      await props.onRun({ overwrite, typed, publicVars: varsOk });
    } catch (err: any) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <Dialog label={t("Deploy preview for {name}", { name: target.name })} width={640} onClose={props.onClose}>
      <DialogHead
        title={plan.restore ? `${t("Restore")} · ${target.name}` : `${t("Preview")} · ${target.name}`}
        sub={`${plan.restore ? t("version of {when}", { when: fmtWhen(plan.restore.at) }) : plan.outputDir === "." ? "./" : plan.outputDir + "/"} → ${target.server?.host ?? ""}:${plan.remoteDir}`}
        onClose={props.onClose}
      />
      <div className="dlg-body">
        <div className="pv-count">
          <div>
            <b style={{ color: "var(--live)" }}>{plan.added.length}</b>
            <span>{t("new")}</span>
          </div>
          <div>
            <b style={{ color: "var(--warn)" }}>{plan.changed.length}</b>
            <span>{t("changed")}</span>
          </div>
          <div>
            <b style={{ color: "var(--crash)" }}>{plan.deleted.length}</b>
            <span>{t("deleted")}</span>
          </div>
          <div>
            <b>{fmtBytes(plan.uploadBytes)}</b>
            <span>{t("to upload, of {total}", { total: fmtBytes(plan.totalBytes) })}</span>
          </div>
        </div>

        {blocked && (
          <div className="pv-box bad">
            <b>
              <Icon name="alert" size={14} /> {t("Deploy blocked: the build output contains secrets")}
            </b>
            {plan.blocked.map((f) => (
              <div key={f} className="mono">
                {f} — {t("this file must not be in the build folder")}
              </div>
            ))}
            {plan.findings.map((f, i) => (
              <div key={i} className="mono">
                {f.file} — {f.name ? t("value of {name} from .env", { name: f.name }) : tm({ code: f.kind })}
              </div>
            ))}
            <span className="note">{t("Remove it from the code or build folder, rebuild, then open the preview again. Rotate any key that may have leaked.")}</span>
          </div>
        )}

        {!!plan.withheld?.length && (
          <div className="pv-box warn">
            <b>
              <Icon name="alert" size={14} /> {t("{n} files from this version are not put back", { n: plan.withheld.length })}
            </b>
            <span className="note">
              {t("They are on Palka's safety list or in .palkaignore now. A copy Palka uploaded earlier is removed from the server.")}
            </span>
            {plan.withheld.slice(0, 12).map((f) => (
              <div key={f} className="mono">
                {f}
              </div>
            ))}
            {plan.withheld.length > 12 && <span className="note">{t("and {n} more", { n: plan.withheld.length - 12 })}</span>}
          </div>
        )}

        {plan.warnings.map((w, i) => (
          <div key={i} className="pv-box warn">
            <Icon name="alert" size={14} /> {tm(w)}
          </div>
        ))}

        {plan.publicVars.length > 0 && (
          <div className={`pv-box ${dangerVars ? "bad" : ""}`}>
            <b>{t(".env variables that end up public")}</b>
            <span className="note">{t("Values prefixed VITE_, NEXT_PUBLIC_, etc. are baked into the JS files and anyone can read them.")}</span>
            {plan.publicVars.map((v) => (
              <div key={v.name} className="pv-var">
                <span className="mono" style={v.danger ? { color: "var(--crash)" } : undefined}>
                  {v.name}
                </span>
                <span className="mono note">{v.masked}</span>
                <span className="mono note ell">{v.files.join(", ")}</span>
              </div>
            ))}
            {dangerVars && (
              <label className="check">
                <input type="checkbox" checked={varsOk} onChange={(e) => setVarsOk(e.target.checked)} />
                <span className={`ck ${varsOk ? "on" : ""}`}>
                  <Icon name="check" size={12} />
                </span>
                {t("I understand the values marked red will be public")}
              </label>
            )}
          </div>
        )}

        {plan.ack === "overwrite" && (
          <div className="pv-box warn">
            <b>{t("The target folder already holds {n} items", { n: plan.folderCount })}</b>
            <span className="note">{t("Files with the same name are overwritten. Other files are left alone.")}</span>
            <label className="check">
              <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
              <span className={`ck ${overwrite ? "on" : ""}`}>
                <Icon name="check" size={12} />
              </span>
              {tx("Overwrite the contents of {dir}", { dir: <span className="mono">{plan.remoteDir}</span> })}
            </label>
          </div>
        )}

        {plan.ack === "type" && (
          <div className="pv-box bad">
            <b>{plan.folder === "wordpress" ? t("This is a WordPress folder") : t("This folder holds another app")}</b>
            <span className="note">{t("The deploy overwrites files with the same name, such as index.html. The existing site may break.")}</span>
            <label className="field">
              {tx("Type {folder} to continue", { folder: <span className="mono">{folder}</span> })}
              <input className="mono" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
            </label>
          </div>
        )}

        {nothing ? (
          <p className="muted">{t("Nothing changed since the last deploy.")}</p>
        ) : (
          <div className="pv-files">
            <FileGroup label={t("New")} files={plan.added} sizes={sizes} tone="var(--live)" />
            <FileGroup label={t("Changed")} files={plan.changed} sizes={sizes} tone="var(--warn)" />
            <FileGroup label={t("Deleted")} files={plan.deleted} sizes={sizes} tone="var(--crash)" />
          </div>
        )}
        <p className="note">
          {plan.skipped ? t("{n} files skipped (.map, .DS_Store, dotfiles).", { n: plan.skipped }) + " " : ""}
          {t("Only files uploaded from here before are deleted, and the folders they leave empty. The preview is valid for 10 minutes.")}
          {plan.deleted.length > 0 && " " + t("Deleted files can still open for a while from a CDN cache (such as Cloudflare) or a browser. Purge the cache if they must be gone right away.")}
        </p>
        {error && <p className="err">{error}</p>}
      </div>
      <div className="dlg-foot">
        <button className="btn sp" onClick={props.onClose}>
          {t("Cancel")}
        </button>
        <button className="btn pri" disabled={!ready || busy} onClick={go}>
          <Icon name="upload" size={14} /> {nothing ? t("No changes") : plan.restore ? t("Restore this version") : t("Deploy {n} files", { n: count })}
        </button>
      </div>
    </Dialog>
  );
}

const FOLDER_KIND: Record<Probe["kind"], [Key, string]> = {
  empty: ["Empty folder. Safe to deploy.", "var(--live)"],
  files: ["The folder already has files. The first deploy needs an overwrite confirmation.", "var(--warn)"],
  wordpress: ["This is a WordPress folder. Deploying here may break the site.", "var(--crash)"],
  app: ["The folder holds another app (package.json, index.php, …).", "var(--crash)"],
};

function SnapshotRow({ snaps, onDrop }: { snaps?: TargetView["snapshots"]; onDrop?: () => void }) {
  return (
    <div className="pv-box">
      <b>{t("Versions saved for undo")}</b>
      <span className="note">
        {snaps?.count
          ? t(
              isMac
                ? "{n} versions on this Mac, {size}. The last 3 deploys are kept; older ones are removed automatically."
                : "{n} versions on this PC, {size}. The last 3 deploys are kept; older ones are removed automatically.",
              { n: snaps.count, size: fmtBytes(snaps.bytes) },
            )
          : t("None yet. Each successful deploy saves a copy of the uploaded files so you can put it back from the history.")}
      </span>
      {!!snaps?.count && onDrop && (
        <div>
          <button className="btn sm" onClick={onDrop}>
            <Icon name="trash" size={12} /> {t("Delete saved versions")}
          </button>
        </div>
      )}
    </div>
  );
}

function DeploySetup(props: {
  app: App;
  sum: DeploySummary;
  target?: TargetView;
  onDropSnapshots?: () => void;
  onClose: () => void;
  onSaved: (s: DeploySummary, targetId: string) => void;
  toast: (kind: ToastData["kind"], text: string) => void;
}) {
  const editing = props.target;
  const [step, setStep] = useState(0);
  const [servers, setServers] = useState<ServerView[] | null>(null);
  const [serverId, setServerId] = useState<string | "new">(editing?.serverId ?? "new");
  const [edit, setEdit] = useState(false);
  const [form, setForm] = useState({ name: "", protocol: "sftp" as Protocol, host: "", port: "22", user: "", auth: "password" as "password" | "key", password: "", keyPath: "", trustCert: false });
  const [tested, setTested] = useState<Probe | null>(null);
  const [browse, setBrowse] = useState<Probe | null>(null);
  const [mkdir, setMkdir] = useState<string | null>(null);
  const [name, setName] = useState(editing?.name ?? (props.sum.targets.length ? "Staging" : "Production"));
  const [siteUrl, setSiteUrl] = useState(editing?.siteUrl ?? "");
  const [buildScript, setBuildScript] = useState(editing?.buildScript ?? "");
  const [outputDir, setOutputDir] = useState(editing?.outputDir ?? "");
  const [isDefault, setIsDefault] = useState(Boolean(editing?.isDefault) || !props.sum.targets.length);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<ServerView[]>("/api/servers").then(
      (list) => {
        setServers(list);
        if (!editing && list.length) setServerId(list[0].id);
      },
      (err) => setError(err.message),
    );
  }, []);

  const saved = servers?.find((s) => s.id === serverId);
  const showForm = serverId === "new" || edit;
  const set = (patch: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...patch }));
    setTested(null);
  };

  function startEdit(s: ServerView) {
    setForm({ name: s.name, protocol: s.protocol, host: s.host, port: String(s.port), user: s.user, auth: s.auth, password: "", keyPath: s.keyPath ?? "", trustCert: Boolean(s.trustCert) });
    setTested(null);
    setEdit(true);
  }

  const payload = () => ({ ...form, port: Number(form.port), password: form.password || undefined });

  async function task(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const test = () =>
    task(async () => {
      const res = await api<Probe>("/api/servers/test", "POST", { ...payload(), id: edit ? serverId : undefined });
      setTested(res);
    });

  async function open(id: string, dir?: string, make?: string) {
    try {
      setBrowse(await api<Probe>(`/api/servers/${id}/browse`, "POST", { dir, mkdir: make }));
    } catch (err) {
      if (dir && !make) setBrowse(await api<Probe>(`/api/servers/${id}/browse`, "POST", {}));
      else throw err;
    }
  }

  const nextFromServer = () =>
    task(async () => {
      let id = serverId;
      if (showForm) {
        if (!tested) throw new Error(t("Test the connection first"));
        const body = { ...payload(), fingerprint: tested.fingerprint };
        const s = edit
          ? await api<ServerView>(`/api/servers/${serverId}`, "PATCH", body)
          : await api<ServerView>("/api/servers", "POST", body);
        id = s.id;
        setServers((list) => [...(list ?? []).filter((x) => x.id !== s.id), s]);
        setServerId(s.id);
        setEdit(false);
      }
      await open(id, editing?.serverId === id ? editing.remoteDir : undefined);
      setStep(1);
    });

  const removeServer = (s: ServerView) =>
    task(async () => {
      await api(`/api/servers/${s.id}`, "DELETE");
      const rest = (servers ?? []).filter((x) => x.id !== s.id);
      setServers(rest);
      setServerId(rest[0]?.id ?? "new");
      props.toast(
        "ok",
        t(isMac ? "Server {name} removed from the Keychain and the list" : "Server {name} removed from Credential Manager and the list", { name: s.name }),
      );
    });

  const save = () =>
    task(async () => {
      const res = await api<{ target: TargetView; summary: DeploySummary }>(`/api/apps/${props.app.id}/deploy/target`, "POST", {
        id: editing?.id,
        name,
        serverId,
        remoteDir: browse!.dir,
        siteUrl,
        buildScript: buildScript.trim() || undefined,
        outputDir: outputDir.trim() || undefined,
        isDefault,
      });
      props.toast("ok", t("Target {name} saved", { name: res.target.name }));
      props.onSaved(res.summary, res.target.id);
    });

  const removeTarget = () =>
    task(async () => {
      const res = await api<{ summary: DeploySummary }>(`/api/apps/${props.app.id}/deploy/delete-target`, "POST", { targetId: editing!.id });
      props.toast("ok", t("Target {name} removed. Files on the server are not touched.", { name: editing!.name }));
      props.onSaved(res.summary, "");
    });

  const blocked = browse ? browse.blocked : "root";
  // Hosting folders never start with a dot; .ssh, .cache etc. are just noise here.
  const folders = (browse?.entries ?? []).filter((e) => e.dir && !e.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name));
  const STEPS = [t("Server"), t("Folder"), t("Site & build")];
  const build = props.sum.build;

  return (
    <Dialog label={editing ? t("Configure target {name}", { name: editing.name }) : t("New deploy target")} width={620} onClose={props.onClose}>
      <DialogHead
        title={editing ? t("Configure {name}", { name: editing.name }) : t("New deploy target")}
        sub={t(isMac ? "Passwords are kept in the macOS Keychain, never in a file." : "Passwords are kept in Windows Credential Manager, never in a file.")}
        onClose={props.onClose}
      />
      <div className="ws-row">
        {STEPS.map((s, i) => (
          <span key={s} className={`ws ${i === step ? "on" : i < step ? "ok" : ""}`}>
            <b>{i < step ? <Icon name="check" size={10} /> : i + 1}</b>
            {s}
          </span>
        ))}
      </div>
      <div className="dlg-body">
        {step === 0 && (
          <>
            {servers && servers.length > 0 && (
              <div className="srv-list">
                {servers.map((s) => (
                  <label key={s.id} className={`rf ${serverId === s.id && !edit ? "sel" : ""}`}>
                    <input type="radio" name="srv" checked={serverId === s.id} onChange={() => (setServerId(s.id), setEdit(false), setTested(null))} />
                    <span className="tag">{PROTO_LABEL[s.protocol]}</span>
                    <span className="ell">
                      {s.name} <span className="note">{s.user}@{s.host}</span>
                    </span>
                    <span className="x">
                      {serverId === s.id && !edit && (
                        <>
                          <button type="button" className="btn sm" onClick={() => startEdit(s)}>
                            {t("Edit")}
                          </button>{" "}
                          <button type="button" className="ib" aria-label={t("Remove server {name}", { name: s.name })} title={t("Remove server")} onClick={() => removeServer(s)}>
                            <Icon name="trash" size={13} />
                          </button>
                        </>
                      )}
                    </span>
                  </label>
                ))}
                <label className={`rf ${serverId === "new" ? "sel" : ""}`}>
                  <input type="radio" name="srv" checked={serverId === "new"} onChange={() => (setServerId("new"), setEdit(false), setForm((f) => ({ ...f, name: "", host: "", user: "", password: "" })), setTested(null))} />
                  <Icon name="plus" size={13} /> {t("New server")}
                </label>
              </div>
            )}
            {showForm && (
              <>
                <div className="seg" role="group" aria-label={t("Protocol")}>
                  {(["sftp", "ftps", "ftp"] as Protocol[]).map((p) => (
                    <button key={p} type="button" className={form.protocol === p ? "on" : ""} onClick={() => set({ protocol: p, port: p === "sftp" ? "22" : "21", auth: p === "sftp" ? form.auth : "password" })}>
                      {PROTO_LABEL[p]}
                    </button>
                  ))}
                </div>
                {form.protocol === "ftp" && <p className="note" style={{ color: "var(--warn)" }}>{t("Plain FTP sends the password unencrypted. Choose SFTP or FTPS if your host supports it.")}</p>}
                <div className="grid srv-grid">
                  <label className="field">
                    Host
                    <input className="mono" value={form.host} placeholder="ftp.domain.com" onChange={(e) => set({ host: e.target.value })} />
                  </label>
                  <label className="field">
                    Port
                    <input className="mono" inputMode="numeric" value={form.port} onChange={(e) => set({ port: e.target.value })} />
                  </label>
                  <label className="field">
                    Username
                    <input className="mono" value={form.user} autoComplete="off" onChange={(e) => set({ user: e.target.value })} />
                  </label>
                  <label className="field">
                    {t("Name (optional)")}
                    <input value={form.name} placeholder={form.host || t("e.g. My hosting")} onChange={(e) => set({ name: e.target.value })} />
                  </label>
                </div>
                {form.protocol === "sftp" && (
                  <div className="seg" role="group" aria-label={t("Sign-in method")}>
                    <button type="button" className={form.auth === "password" ? "on" : ""} onClick={() => set({ auth: "password" })}>
                      {t("Password")}
                    </button>
                    <button type="button" className={form.auth === "key" ? "on" : ""} onClick={() => set({ auth: "key" })}>
                      SSH key
                    </button>
                  </div>
                )}
                {form.auth === "key" && (
                  <label className="field">
                    {t("SSH key path (leave empty to use ssh-agent)")}
                    <input className="mono" value={form.keyPath} placeholder="~/.ssh/id_ed25519" onChange={(e) => set({ keyPath: e.target.value })} />
                  </label>
                )}
                <label className="field">
                  {form.auth === "key" ? t("Key passphrase (optional)") : t("Password")}
                  <input
                    type="password"
                    value={form.password}
                    autoComplete="new-password"
                    placeholder={
                      edit && saved?.hasPassword
                        ? t(isMac ? "stored in the Keychain · type to replace" : "stored in Credential Manager · type to replace")
                        : ""
                    }
                    onChange={(e) => set({ password: e.target.value })}
                  />
                </label>
                {form.protocol === "ftps" && (
                  <label className="check">
                    <input type="checkbox" checked={form.trustCert} onChange={(e) => set({ trustCert: e.target.checked })} />
                    <span className={`ck ${form.trustCert ? "on" : ""}`}>
                      <Icon name="check" size={12} />
                    </span>
                    {t("Trust this server's certificate (common on shared hosting)")}
                  </label>
                )}
                <div className="rowx">
                  <button type="button" className="btn" disabled={busy || !form.host || !form.user} onClick={test}>
                    {t("Test connection")}
                  </button>
                  {tested && (
                    <span className="note ell" style={{ color: "var(--live)" }}>
                      <Icon name="check" size={12} /> {t("Connected")}{tested.fingerprint ? ` · ${tested.fingerprint}` : ""}
                    </span>
                  )}
                </div>
                {tested?.fingerprint && <p className="note">{t("This fingerprint is saved. If it ever changes, the deploy stops before the password is sent.")}</p>}
              </>
            )}
          </>
        )}

        {step === 1 && browse && (
          <>
            <div className="rowx">
              <button
                type="button"
                className="ib line"
                aria-label={t("Up one folder")}
                title={t("Up one folder")}
                disabled={browse.dir === "/"}
                onClick={() => task(() => open(serverId, browse.dir.replace(/\/[^/]+\/?$/, "") || "/"))}
              >
                <Icon name="up" size={14} />
              </button>
              <span className="mono ell grow" style={{ fontSize: 13 }}>
                {browse.dir}
              </span>
              <button type="button" className="btn sm" onClick={() => setMkdir(mkdir === null ? "" : null)}>
                <Icon name="plus" size={12} /> {t("New folder")}
              </button>
            </div>
            {mkdir !== null && (
              <form
                className="rowx"
                onSubmit={(e) => {
                  e.preventDefault();
                  void task(async () => {
                    await open(serverId, browse.dir, mkdir);
                    await open(serverId, `${browse.dir.replace(/\/$/, "")}/${mkdir}`);
                    setMkdir(null);
                  });
                }}
              >
                <input className="mono inp fld-in" autoFocus value={mkdir} placeholder={t("folder-name")} onChange={(e) => setMkdir(e.target.value)} />
                <button className="btn sm" disabled={!mkdir.trim() || busy}>
                  {t("Create")}
                </button>
              </form>
            )}
            <div className="rbrowse">
              {folders.length === 0 && <div className="rf note">{t("No subfolders")}</div>}
              {folders.map((e) => (
                  <button key={e.name} type="button" className="rf" onClick={() => task(() => open(serverId, `${browse.dir.replace(/\/$/, "")}/${e.name}`))}>
                    <Icon name="folder" size={13} /> {e.name}
                  </button>
                ))}
              {browse.entries.some((e) => !e.dir) && (
                <div className="rf note">{t("{n} files in this folder", { n: browse.entries.filter((e) => !e.dir).length })}</div>
              )}
            </div>
            {blocked ? (
              <p className="note" style={{ color: "var(--warn)" }}>
                {blocked === "account"
                  ? t("This is the home of the hosting account. Pick a subfolder, such as public_html.")
                  : t("This is the root of the server. Pick a subfolder.")}
              </p>
            ) : (
              <p className="note" style={{ color: FOLDER_KIND[browse.kind][1] }}>
                {tx("Deploy to {dir}.", { dir: <span className="mono">{browse.dir}</span> })} {t(FOLDER_KIND[browse.kind][0])}
              </p>
            )}
          </>
        )}

        {step === 2 && (
          <>
            <div className="grid">
              <label className="field">
                {t("Target name")}
                <input value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label className="field">
                {t("Site address (for verification)")}
                <input className="mono" value={siteUrl} placeholder="https://domain.com" onChange={(e) => setSiteUrl(e.target.value)} />
              </label>
            </div>
            {build.supported && (
              <div className="grid">
                <label className="field">
                  {t("Build script")}
                  <input className="mono" value={buildScript} placeholder={build.script ?? t("no build")} onChange={(e) => setBuildScript(e.target.value)} />
                </label>
                <label className="field">
                  {t("Output folder")}
                  <input className="mono" value={outputDir} placeholder={build.outputDir} onChange={(e) => setOutputDir(e.target.value)} />
                </label>
              </div>
            )}
            <p className="note">
              {t("Leave empty to auto-detect")}{build.framework ? ` (${build.framework})` : ""}: {build.script ? <span className="mono">{build.command}</span> : t("sent as is")} →{" "}
              <span className="mono">{build.outputDir}/</span>
            </p>
            <label className="check">
              <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
              <span className={`ck ${isDefault ? "on" : ""}`}>
                <Icon name="check" size={12} />
              </span>
              {t("Main target (selected first)")}
            </label>
            {editing && (
              <SnapshotRow snaps={props.sum.targets.find((x) => x.id === editing.id)?.snapshots} onDrop={props.onDropSnapshots} />
            )}
          </>
        )}
        {error && <p className="err">{error}</p>}
      </div>
      <div className="dlg-foot">
        {editing && step === 0 && (
          <button className="btn danger" disabled={busy} onClick={removeTarget}>
            {t("Remove target")}
          </button>
        )}
        {step > 0 && (
          <button className="btn" disabled={busy} onClick={() => setStep(step - 1)}>
            {t("Back")}
          </button>
        )}
        <button className="btn sp" onClick={props.onClose}>
          {t("Cancel")}
        </button>
        {step === 0 && (
          <button className="btn pri" disabled={busy || !servers || (showForm && !tested)} onClick={nextFromServer}>
            {busy ? t("Connecting…") : t("Next")}
          </button>
        )}
        {step === 1 && (
          <button className="btn pri" disabled={busy || !!blocked} onClick={() => setStep(2)}>
            {t("Use this folder")}
          </button>
        )}
        {step === 2 && (
          <button className="btn pri" disabled={busy || !name.trim()} onClick={save}>
            {t("Save target")}
          </button>
        )}
      </div>
    </Dialog>
  );
}

/* ───────── Detail pane ───────── */

type Tab = "log" | "deploy" | "settings";

interface DetailProps {
  app: App;
  tunnel: TunnelInfo | null;
  history?: { cpu: number[]; mem: number[] };
  tab: Tab;
  setTab: (t: Tab) => void;
  act: (app: App, action: string) => Promise<boolean>;
  share: (app: App) => void;
  copy: (text: string, what: string) => void;
  toast: (kind: ToastData["kind"], text: string) => void;
  refresh: () => void;
  remove: (app: App) => void;
  back: () => void;
}

function Detail(props: DetailProps) {
  const { app, act, copy } = props;
  const [qr, setQr] = useState(false);
  const running = app.status === "running";
  const active = running || app.status === "starting";
  const share = app.share;
  const local = app.localUrl ? stripUrl(app.localUrl) : null;

  useEffect(() => setQr(false), [app.id, share?.url]);

  async function toggleAutostart() {
    try {
      await api(`/api/apps/${app.id}`, "PATCH", { autostart: !app.autostart });
      props.refresh();
    } catch (err: any) {
      props.toast("err", err.message);
    }
  }

  return (
    <>
      <header className="d-head">
        <div className="d-bar">
          <button className="ib back" onClick={props.back} aria-label={t("Back to the list")}>
            <Icon name="back" />
          </button>
          <span className="crumb mono ell">
            {app.group ?? t("No group")} / {app.id}
          </span>
          <button className="ib" title={`${t("Open in editor")} (E)`} aria-label={t("Open in editor")} onClick={() => act(app, "editor")}>
            <Icon name="code" />
          </button>
          <button className="ib" title={`${t("Open terminal")} (T)`} aria-label={t("Open terminal")} onClick={() => act(app, "terminal")}>
            <Icon name="terminal" />
          </button>
          <button
            className="ib"
            title={t(isMac ? "Show in Finder" : "Show in Explorer")}
            aria-label={t(isMac ? "Show in Finder" : "Show in Explorer")}
            onClick={() => act(app, "finder")}
          >
            <Icon name="folder" />
          </button>
        </div>
        <div className="d-name">
          <h2>{app.name}</h2>
          <span className={`pill ${app.status}`}>
            <span className={`lamp ${app.status}`} />
            {t(STATUS_LABEL[app.status])}
            {running && app.startedAt ? ` · ${uptime(app.startedAt)}` : ""}
          </span>
        </div>
        <p className="d-meta mono">
          {app.path} · {typeLabel(app)} · {commandLabel(app)}
        </p>
        {app.status === "crashed" && (
          <p className="d-err mono">
            exit {app.exitCode ?? "?"}
            {app.lastError ? ` · ${app.lastError}` : ""}
          </p>
        )}
        {app.reason && (app.status === "crashed" || app.status === "starting") && (
          <p className="d-err">{tm(app.reason)}</p>
        )}
        <div className="d-acts">
          {active ? (
            <>
              <button className="btn" onClick={() => act(app, "restart")}>
                <Icon name="retry" /> Restart
              </button>
              <button className="btn" onClick={() => act(app, "stop")}>
                <Icon name="stop" /> Stop
              </button>
            </>
          ) : (
            <button className={app.status === "crashed" ? "btn" : "btn pri"} onClick={() => act(app, "start")}>
              <Icon name={app.status === "crashed" ? "retry" : "play"} /> {app.status === "crashed" ? t("Try again") : "Start"}
            </button>
          )}
          {running && (
            <a className="btn pri" href={openUrl(app)} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}>
              {t("Open")} <Icon name="ext" size={14} />
            </a>
          )}
        </div>
      </header>

      <div className="d-body">
        <div className="cards two">
          <section className="card">
            <div className="cap">{t("Local address")}</div>
            {[local, `localhost:${app.port}`].map(
              (addr) =>
                addr && (
                  <div key={addr} className={`addr mono ${running ? "" : "off"}`}>
                    {running ? (
                      <a className="ell" href={`http://${addr}`} target="_blank" rel="noreferrer">
                        {addr}
                      </a>
                    ) : (
                      <span className="ell">{addr}</span>
                    )}
                    <button className="ib" aria-label={t("Copy {what}", { what: addr })} title={t("Copy")} onClick={() => copy(`http://${addr}`, t("Address"))}>
                      <Icon name="copy" size={14} />
                    </button>
                  </div>
                ),
            )}
          </section>

          {!share ? (
            <section className="card">
              <div className="cap">
                <Icon name="globe" size={12} /> Internet
              </div>
              <p className="muted" style={{ fontSize: 12, marginBottom: 10 }}>
                {props.tunnel && !props.tunnel.installed
                  ? t("cloudflared is not installed — see Online preview.")
                  : `${t("Not shared")} · ${props.tunnel?.mode === "named" ? `${app.subdomain || app.id}.${props.tunnel.domain ?? ""}` : "quick tunnel"}`}
              </p>
              <button className="btn sm" disabled={!running} title={running ? undefined : t("Start the app first")} onClick={() => props.share(app)}>
                <Icon name="globe" size={14} /> {t("Open to the internet")}
              </button>
              {props.tunnel?.installed !== false && <AccessPanel app={app} toast={props.toast} refresh={props.refresh} />}
            </section>
          ) : (
            <section className="card netc">
              <div className="cap">
                <span className="lamp net" /> {t("Open to the internet")}
                <span className="grow" />
                <span style={{ textTransform: "none", letterSpacing: 0 }}>{share.mode === "named" ? "subdomain" : "quick tunnel"}</span>
              </div>
              {share.status === "starting" && <p className="muted">{t("Connecting… asking Cloudflare for an address…")}</p>}
              {share.status === "error" && <p className="err">{t("Share failed:")} {tm(share.error)}</p>}
              {share.status === "online" && share.url && (
                <a className="share-url mono" href={share.link ?? share.url} target="_blank" rel="noreferrer">
                  {stripUrl(share.url)}
                </a>
              )}
              <div className="share-acts">
                {share.status === "online" && share.url && (
                  <>
                    <button className="btn sm" onClick={() => copy(share.link ?? share.url!, app.access?.protected ? t("Private link") : t("Share link"))}>
                      <Icon name="copy" size={14} /> {app.access?.protected ? t("Copy private link") : t("Copy")}
                    </button>
                    <button className="btn sm" aria-expanded={qr} onClick={() => setQr(!qr)}>
                      <Icon name="qr" size={14} /> QR
                    </button>
                  </>
                )}
                {share.status === "error" && (
                  <button className="btn sm" disabled={!running} onClick={() => act(app, "share")}>
                    <Icon name="retry" size={14} /> {t("Try again")}
                  </button>
                )}
                <button className="btn sm danger" onClick={() => act(app, "unshare")}>
                  {share.status === "error" ? t("Close") : "Stop share"}
                </button>
              </div>
              {qr && share.url && (
                <div className="qrpop">
                  <QrCode text={share.link ?? share.url} />
                  <span>
                    <span className="cap" style={{ color: "var(--net)" }}>
                      {t("Scan to open on your phone")}
                    </span>
                    <br />
                    {t("Point your phone camera at it to open this app.")}
                  </span>
                </div>
              )}
              {share.status !== "error" && <AccessPanel app={app} live toast={props.toast} refresh={props.refresh} />}
            </section>
          )}
        </div>

        <div className="cards three">
          <section className="card metric">
            <div className="cap">CPU</div>
            <b>
              {app.usage ? app.usage.cpu.toFixed(1) : "—"}
              {app.usage && <small> %</small>}
            </b>
            <Spark data={props.history?.cpu ?? []} floor={5} color="var(--live)" area />
          </section>
          <section className="card metric">
            <div className="cap">RAM</div>
            <b>
              {app.usage ? app.usage.mem : "—"}
              {app.usage && <small> MB</small>}
            </b>
            <Spark data={props.history?.mem ?? []} floor={64} color="var(--net)" area />
          </section>
          <section className="card info">
            <div className="kv">
              Port <b>{app.port}</b>
            </div>
            <div className="kv">
              PID <b>{app.pid ?? "—"}</b>
            </div>
            <div className="kv">
              Autostart
              <button
                className={`sw ${app.autostart ? "on" : ""}`}
                role="switch"
                aria-checked={Boolean(app.autostart)}
                aria-label={t("Start automatically when Palka launches")}
                onClick={toggleAutostart}
              />
            </div>
          </section>
        </div>

        <div className="tabs" role="tablist">
          <button className={`tab ${props.tab === "log" ? "on" : ""}`} role="tab" aria-selected={props.tab === "log"} onClick={() => props.setTab("log")}>
            Log
          </button>
          <button className={`tab ${props.tab === "deploy" ? "on" : ""}`} role="tab" aria-selected={props.tab === "deploy"} onClick={() => props.setTab("deploy")}>
            Deploy
            {app.deploy && app.deploy.phase !== "idle" && <span className="mono note"> {app.deploy.pct ?? 0}%</span>}
          </button>
          <button
            className={`tab ${props.tab === "settings" ? "on" : ""}`}
            role="tab"
            aria-selected={props.tab === "settings"}
            onClick={() => props.setTab("settings")}
          >
            {t("Settings")}
          </button>
        </div>
        {props.tab === "log" ? (
          <Logs key={app.id} app={app} toast={props.toast} />
        ) : props.tab === "deploy" ? (
          <DeployTab key={app.id} app={app} toast={props.toast} copy={props.copy} refresh={props.refresh} showLog={() => props.setTab("log")} />
        ) : (
          <Settings key={app.id} app={app} tunnel={props.tunnel ?? null} toast={props.toast} onSaved={props.refresh} onDelete={() => props.remove(app)} />
        )}
      </div>
    </>
  );
}

/* ───────── Root ───────── */

type DialogState = null | "add" | "scan" | "tunnel" | "keys" | "path" | "update" | { share: App };

const FILTERS: [key: string, label: Key][] = [
  ["all", "All apps"],
  ["running", "Running"],
  ["crashed", "Crashed"],
  ["online", "Online"],
];

function matches(app: App, filter: string): boolean {
  if (filter === "all") return true;
  if (filter === "running") return app.status === "running" || app.status === "starting";
  if (filter === "crashed") return app.status === "crashed";
  if (filter === "online") return Boolean(app.share);
  return (app.group ?? "") === filter.slice(2);
}

function Root() {
  const locale = useLocale();
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  const [all, setAll] = useState<App[] | null>(null);
  const [tunnel, setTunnel] = useState<TunnelInfo | null>(null);
  const [autostart, setAutostart] = useState<AutostartInfo | null>(null);
  useEffect(() => {
    api<AutostartInfo>("/api/autostart").then(setAutostart, () => {});
  }, []);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(() => store.get("lam.updateDismissed"));
  const [announceHidden, setAnnounceHidden] = useState(() => store.get("lam.announceHidden"));
  const [offline, setOffline] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [filter, setFilter] = useState("all");
  const [dialog, setDialog] = useState<DialogState>(null);
  // The settings menu behaves like a menu: a click outside it, Escape, or an item that opens a dialog
  // closes it. Items that change in place (data-keep: theme, language, login) leave it open to click again.
  const [prefsOpen, setPrefsOpen] = useState(false);
  const togglePrefs = () => setPrefsOpen((open) => !open);
  const prefsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!prefsOpen) return;
    const down = (e: PointerEvent) => {
      if (!prefsRef.current?.contains(e.target as Node)) setPrefsOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPrefsOpen(false);
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key);
    };
  }, [prefsOpen]);
  const [palette, setPalette] = useState(false);
  const [toasts, setToasts] = useState<ToastData[]>([]);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [detailOpen, setDetailOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("log");
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const history = useRef(new Map<string, { cpu: number[]; mem: number[] }>());
  const pending = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const toastSeq = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const [list, info] = await Promise.all([api<App[]>("/api/apps"), api<TunnelInfo>("/api/tunnel")]);
      const seen = new Set<string>();
      for (const app of list) {
        seen.add(app.id);
        if (!app.usage) {
          history.current.delete(app.id);
          continue;
        }
        const h = history.current.get(app.id) ?? { cpu: [], mem: [] };
        h.cpu = [...h.cpu, app.usage.cpu].slice(-SAMPLES);
        h.mem = [...h.mem, app.usage.mem].slice(-SAMPLES);
        history.current.set(app.id, h);
      }
      for (const id of history.current.keys()) if (!seen.has(id)) history.current.delete(id);
      setAll(list);
      setTunnel(info);
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [refresh]);

  const toast = useCallback((kind: ToastData["kind"], text: string, action?: ToastData["action"]) => {
    const id = ++toastSeq.current;
    setToasts((prev) => [...prev.slice(-2), { id, kind, text, action }]);
  }, []);
  const closeToast = (id: number) => setToasts((prev) => prev.filter((t) => t.id !== id));

  /* Updates: the daemon checks once a day; the dashboard polls faster while an install runs or the dialog is open. */
  const loadedVersion = useRef<string | null>(null);
  const updateFast = dialog === "update" || updateRunning(update?.install);
  /* While an install waits for the apps to stop, look often enough to see it start. */
  const updateEvery = updateFast ? 2000 : update?.later ? 5000 : 5 * 60_000;
  useEffect(() => {
    let stop = false;
    const load = () =>
      api<UpdateInfo>("/api/update").then(
        (info) => {
          if (stop) return;
          setUpdate(info);
          loadedVersion.current ??= info.version;
          const done = info.install;
          if (done?.finishedAt && !updateRunning(done) && store.get("lam.updateSeen") !== done.finishedAt) {
            store.set("lam.updateSeen", done.finishedAt);
            if (Date.now() - Date.parse(done.finishedAt) < 30 * 60_000 && done.to) {
              const moved = done.shares?.filter((s) => s.status === "failed" || (s.before && s.before !== s.after)).length;
              if (done.phase === "done" && moved)
                toast("ok", t("Palka {version} is installed. Some online previews changed.", { version: done.to }), {
                  label: t("Details"),
                  run: () => setDialog("update"),
                });
              else if (done.phase === "done") toast("ok", t("Palka {version} is installed.", { version: done.to }));
              else toast("err", done.error ?? t("The update failed."), { label: t("Details"), run: () => setDialog("update") });
            }
          }
          if (loadedVersion.current !== info.version) {
            loadedVersion.current = info.version;
            toast("ok", t("Palka was updated to {version}.", { version: info.version }), { label: t("Reload"), run: () => location.reload() });
          }
        },
        () => {},
      );
    load();
    const timer = setInterval(load, updateEvery);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [updateEvery, toast]);

  /* Derived lists */
  const apps = useMemo(() => (all ?? []).filter((a) => !hidden.has(a.id)), [all, hidden]);
  const groupNames = useMemo(
    () => [...new Set(apps.map((a) => a.group).filter((g): g is string => Boolean(g)))].sort((a, b) => a.localeCompare(b)),
    [apps],
  );
  const hasUngrouped = apps.some((a) => !a.group);
  const visible = apps.filter((a) => matches(a, filter));
  const sections = [...groupNames, ""]
    .map((name) => ({ name, apps: visible.filter((a) => (a.group ?? "") === name).sort((a, b) => a.name.localeCompare(b.name)) }))
    .filter((s) => s.apps.length > 0);
  const flat = sections.flatMap((s) => s.apps);
  const current = flat.find((a) => a.id === sel) ?? flat[0] ?? null;

  const count = (f: string) => apps.filter((a) => matches(a, f)).length;
  const byStatus = (s: Status) => apps.filter((a) => a.status === s).length;
  const onlineCount = count("online");
  const totalCpu = apps.reduce((sum, a) => sum + (a.usage?.cpu ?? 0), 0);
  const totalMem = apps.reduce((sum, a) => sum + (a.usage?.mem ?? 0), 0);
  const ports = apps.map((a) => a.port);
  const filterLabel = FILTERS.find(([key]) => key === filter)?.[1];
  const title = filterLabel ? t(filterLabel) : filter.slice(2) || t("No group");

  useEffect(() => {
    if (filter !== "all" && filter.startsWith("g:") && all && count(filter) === 0) setFilter("all");
  }, [all, filter]);

  /* Actions */
  const select = (id: string, open = false) => {
    setSel(id);
    if (open) setDetailOpen(true);
  };

  const act = useCallback(
    async (app: App, action: string): Promise<boolean> => {
      try {
        await api(`/api/apps/${app.id}/${action}`, "POST", action === "share" ? { lang: getLocale() } : undefined);
        void refresh();
        return true;
      } catch (err: any) {
        const message = String(err.message);
        const portBusy = err.code === "app.portBusy";
        toast(
          "err",
          message,
          portBusy
            ? {
                label: t("Change port"),
                run: () => {
                  setFilter("all");
                  setSel(app.id);
                  setTab("settings");
                  setDetailOpen(true);
                },
              }
            : undefined,
        );
        void refresh();
        return false;
      }
    },
    [refresh, toast],
  );

  const toggle = (app: App) => act(app, app.status === "running" || app.status === "starting" ? "stop" : "start");

  const copy = (text: string, what: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast("ok", t("{what} copied", { what })),
      () => toast("err", t("Could not copy to the clipboard")),
    );

  function share(app: App) {
    if (app.status !== "running") return toast("err", t("Start the app before sharing it"));
    let trusted: string[] = [];
    try {
      trusted = JSON.parse(store.get("lam-share-ok") ?? "[]");
    } catch {}
    if (trusted.includes(app.id)) void act(app, "share");
    else setDialog({ share: app });
  }

  function confirmShare(app: App, remember: boolean) {
    if (remember) {
      let trusted: string[] = [];
      try {
        trusted = JSON.parse(store.get("lam-share-ok") ?? "[]");
      } catch {}
      store.set("lam-share-ok", JSON.stringify([...new Set([...trusted, app.id])]));
    }
    setDialog(null);
    void act(app, "share");
  }

  async function bulk(action: "start" | "stop", group?: string) {
    try {
      const res = await api<{ results: { name: string; error?: Msg }[] }>("/api/bulk", "POST", { action, group });
      const failed = res.results.filter((r) => r.error);
      if (failed.length) toast("err", failed.map((r) => `${r.name}: ${tm(r.error)}`).join(" · "));
      else toast("ok", action === "start" ? t("{n} apps started", { n: res.results.length }) : t("{n} apps stopped", { n: res.results.length }));
    } catch (err: any) {
      toast("err", err.message);
    }
    void refresh();
  }

  /** Delete is deferred a few seconds so it can be undone; the row is hidden meanwhile. */
  function remove(app: App) {
    setHidden((prev) => new Set(prev).add(app.id));
    setDetailOpen(false);
    setTab("log");
    const unhide = () =>
      setHidden((prev) => {
        const next = new Set(prev);
        next.delete(app.id);
        return next;
      });
    const timer = setTimeout(async () => {
      pending.current.delete(app.id);
      try {
        await api(`/api/apps/${app.id}`, "DELETE");
      } catch (err: any) {
        toast("err", t("Could not remove {name}: {error}", { name: app.name, error: err.message }));
      }
      await refresh();
      unhide();
    }, TOAST_MS.undo);
    pending.current.set(app.id, timer);
    toast("undo", t("{name} removed", { name: app.name }), {
      label: t("Undo"),
      run: () => {
        clearTimeout(timer);
        pending.current.delete(app.id);
        unhide();
      },
    });
  }

  useEffect(() => {
    const flush = () => {
      for (const [id, timer] of pending.current) {
        clearTimeout(timer);
        void fetch(`/api/apps/${id}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: "{}", keepalive: true });
      }
      pending.current.clear();
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);

  async function toggleLoginStart() {
    if (!autostart) return;
    try {
      const next = await api<AutostartInfo>("/api/autostart", "POST", { enabled: !autostart.enabled });
      setAutostart(next);
      toast(
        "ok",
        next.enabled
          ? next.managed
            ? t("The daemon will start automatically at login.")
            : t("The daemon will start automatically from your next login. The daemon running now is not restarted.")
          : t("The daemon will no longer start at login."),
      );
    } catch (err: any) {
      toast("err", err.message);
    }
  }

  function cycleLang() {
    const order: LocalePref[] = ["auto", "en", "id"];
    setLocalePref(order[(order.indexOf(getLocalePref()) + 1) % order.length]!);
  }

  function cycleTheme() {
    const next: Theme = theme === "auto" ? "light" : theme === "light" ? "dark" : "auto";
    setTheme(next);
    applyTheme(next);
    store.set("lam-theme", next);
  }

  /* Keyboard */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((open) => !open);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || palette || dialog) return;
      const target = e.target as HTMLElement;
      if (target.closest("input, textarea, select, [contenteditable]")) return;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const move = (delta: number) => {
        if (!flat.length) return;
        const at = current ? flat.findIndex((a) => a.id === current.id) : -1;
        const next = flat[Math.max(0, Math.min(flat.length - 1, at + delta))]!;
        setSel(next.id);
        document.getElementById(`row-${next.id}`)?.scrollIntoView({ block: "nearest" });
      };
      if (key === "ArrowDown" || key === "j") move(1);
      else if (key === "ArrowUp" || key === "k") move(-1);
      else if (key === "n") setDialog("add");
      else if (key === "?") setDialog("keys");
      else if (key === "/") setPalette(true);
      else if (key === "Escape" && detailOpen) setDetailOpen(false);
      else if (!current) return;
      else if (key === "s") void toggle(current);
      else if (key === "r") void act(current, "restart");
      else if (key === "o" && current.status === "running") window.open(openUrl(current), "_blank", "noreferrer");
      else if (key === "l") setTab("log");
      else if (key === "p") setTab("deploy");
      else if (key === "e") void act(current, "editor");
      else if (key === "t") void act(current, "terminal");
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /* Palette items */
  function buildPalette(q: string): PalItem[] {
    const items: PalItem[] = [];
    const hits = q ? apps.filter((a) => a.name.toLowerCase().includes(q) || a.id.includes(q)) : apps;
    for (const app of hits.slice(0, q ? 6 : 5)) {
      items.push({
        key: `app-${app.id}`,
        section: "App",
        icon: <Fw of={app} className="ic" />,
        label: highlight(app.name, q),
        sub: (
          <>
            <span className={`lamp ${app.status}`} />
            {t(STATUS_LABEL[app.status])} · :{app.port}
            {app.group ? ` · ${app.group}` : ""}
          </>
        ),
        hint: t("select"),
        run: () => {
          setFilter("all");
          select(app.id, true);
        },
      });
    }
    const ok = (label: string) => !q || hits.length > 0 || label.toLowerCase().includes(q);
    const target = q && hits.length ? hits[0]! : current;
    if (target) {
      const active = target.status === "running" || target.status === "starting";
      const section = t("Actions for {name}", { name: target.name });
      const add = (key: string, icon: string, label: string, run: () => void, hint?: string) => {
        if (!ok(label)) return;
        items.push({
          key: `act-${key}`,
          section,
          icon: (
            <span className="ic">
              <Icon name={icon} size={14} />
            </span>
          ),
          label,
          hint: hint && <kbd className="kbd">{hint}</kbd>,
          run,
        });
      };
      const focus = () => {
        setFilter("all");
        setSel(target.id);
      };
      if (active) {
        add("stop", "stop", "Stop", () => void act(target, "stop"), "S");
        add("restart", "retry", "Restart", () => void act(target, "restart"), "R");
      } else {
        add("start", target.status === "crashed" ? "retry" : "play", target.status === "crashed" ? t("Try starting again") : "Start", () => void act(target, "start"), "S");
      }
      if (target.status === "running") add("open", "ext", t("Open in browser"), () => window.open(openUrl(target), "_blank", "noreferrer"), "O");
      add(
        "log",
        "list",
        t("View logs"),
        () => {
          focus();
          setTab("log");
          setDetailOpen(true);
        },
        "L",
      );
      add(
        "deploy",
        "upload",
        t("Deploy to hosting"),
        () => {
          focus();
          setTab("deploy");
          setDetailOpen(true);
        },
        "P",
      );
      add("terminal", "terminal", t("Open a terminal in the project folder"), () => void act(target, "terminal"), "T");
      add("editor", "code", t("Open in editor"), () => void act(target, "editor"), "E");
      if (target.status === "running" && !target.share) add("share", "globe", t("Open to the internet"), () => share(target));
    }
    const runningCount = count("running");
    const commands: [string, string, string, () => void, string?][] = [
      ["add", "plus", t("Add app from folder…"), () => setDialog("add"), "N"],
      ["scan", "folder", t("Scan folder…"), () => setDialog("scan")],
      ["tunnel", "globe", t("Online preview…"), () => setDialog("tunnel")],
      ["startall", "play", t("Start all apps"), () => void bulk("start")],
      ["stopall", "stop", t("Stop all running apps · {n}", { n: runningCount }), () => void bulk("stop")],
      ["theme", "theme", t("Change theme (now: {theme})", { theme: t(THEME_LABEL[theme]) }), cycleTheme],
      ...(autostart
        ? [["login", "play", autostart.enabled ? t("Don't start the daemon at login") : t("Start the daemon at login"), () => void toggleLoginStart()] as [string, string, string, () => void]]
        : []),
      ["lang", "globe", t("Change language (now: {lang})", { lang: t(LANG_LABEL[getLocalePref()]) }), cycleLang],
      ["path", "terminal", t("PATH for apps…"), () => setDialog("path")],
      ["update", "up", t("Check for updates…"), () => setDialog("update")],
      ["keys", "keyboard", t("Keyboard shortcuts"), () => setDialog("keys"), "?"],
    ];
    for (const [key, icon, label, run, hint] of commands) {
      if (q && !label.toLowerCase().includes(q)) continue;
      if (key === "stopall" && runningCount === 0) continue;
      items.push({
        key: `cmd-${key}`,
        section: t("Commands"),
        icon: (
          <span className="ic">
            <Icon name={icon} size={14} />
          </span>
        ),
        label,
        hint: hint && <kbd className="kbd">{hint}</kbd>,
        run,
      });
    }
    return items;
  }

  /* Render helpers */
  const rowSub = (app: App): ReactNode => {
    if (app.status === "running") return `${t("Running")} · ${uptime(app.startedAt)} · ${typeLabel(app)}`;
    if (app.status === "starting") {
      if (app.reason) {
        return (
          <>
            {t("Starting…")} · <span className="ell">{tm(app.reason)}</span>
          </>
        );
      }
      return `${t("Starting…")} · ${t("waiting for the port")}`;
    }
    if (app.status === "crashed") {
      return (
        <>
          {t("Crashed")} · exit {app.exitCode ?? "?"}
          {app.reason ? (
            <span className="ell only-desk"> · {tm(app.reason)}</span>
          ) : (
            app.lastError && <span className="mono ell only-desk"> · {app.lastError}</span>
          )}
        </>
      );
    }
    return `${t("Stopped")} · ${typeLabel(app)}`;
  };

  const filterChips: [string, string, number][] = [
    ["all", t("All"), apps.length],
    ["running", t("Running"), count("running")],
    ["crashed", t("Crashed"), count("crashed")],
    ["online", t("Online"), onlineCount],
  ];

  return (
    <div className={`shell ${detailOpen && current ? "open" : ""}`}>
      <aside className="side">
        <div className="brand">
          <Logo size={32} open={!offline} />
          <div>
            <b>Palka</b>
            <small className="mono">
              <span className={`lamp ${offline ? "crashed" : "running"}`} />
              daemon :{location.port || "80"}
            </small>
          </div>
        </div>
        <nav aria-label={t("Filter apps")}>
          {FILTERS.map(([key, label]) => (
            <button key={key} className={`nav ${filter === key ? "on" : ""}`} aria-current={filter === key} onClick={() => setFilter(key)}>
              <span style={{ color: key === "online" ? "var(--net)" : key === "crashed" && count(key) ? "var(--crash)" : undefined, display: "flex" }}>
                <Icon name={key === "all" ? "grid" : key === "running" ? "play" : key === "crashed" ? "crash" : "globe"} />
              </span>
              {t(label)}
              <span className="n" style={{ color: key === "crashed" && count(key) ? "var(--crash)" : undefined }}>
                {count(key)}
              </span>
            </button>
          ))}
          {(groupNames.length > 0 || hasUngrouped) && <div className="cap">{t("Groups")}</div>}
          {groupNames.map((name, i) => (
            <button key={name} className={`nav ${filter === `g:${name}` ? "on" : ""}`} onClick={() => setFilter(`g:${name}`)}>
              <span className="sq" style={{ background: GROUP_COLORS[i % GROUP_COLORS.length] }} />
              <span className="ell">{name}</span>
              <span className="n">{count(`g:${name}`)}</span>
            </button>
          ))}
          {hasUngrouped && groupNames.length > 0 && (
            <button className={`nav ${filter === "g:" ? "on" : ""}`} onClick={() => setFilter("g:")}>
              <span className="sq none" />
              {t("No group")}
              <span className="n">{count("g:")}</span>
            </button>
          )}
        </nav>
        <div className="machine">
          <div className="cap">{t("This machine")}</div>
          <div className="meter">
            CPU app <b>{totalCpu.toFixed(1)}%</b>
          </div>
          <div className="bar">
            <i style={{ width: `${Math.min(100, totalCpu)}%` }} />
          </div>
          <div className="meter">
            RAM app <b>{totalMem >= 1024 ? `${(totalMem / 1024).toFixed(1)} GB` : `${Math.round(totalMem)} MB`}</b>
          </div>
          <div className="bar net">
            <i style={{ width: `${Math.min(100, (totalMem / 4096) * 100)}%` }} />
          </div>
        </div>
        <div className="prefs-wrap" ref={prefsRef}>
        {prefsOpen && (
          <div className="prefs" id="side-prefs" onClick={(e) => (e.target as HTMLElement).closest("button:not([data-keep])") && setPrefsOpen(false)}>
            <button className="nav" onClick={() => setDialog("tunnel")}>
              <Icon name="globe" /> Online preview
              {tunnel && !tunnel.installed && <span className="n">{t("not ready")}</span>}
            </button>
            {autostart && (
              <button
                className="nav"
                data-keep onClick={toggleLoginStart}
                role="switch"
                aria-checked={autostart.enabled}
                title={t(isMac ? "Start the Palka daemon when you log in to macOS" : "Start the Palka daemon when you sign in to Windows")}
              >
                <Icon name="play" /> {t("Start at login")}
                <span className="n">{autostart.enabled ? t("on") : t("off")}</span>
              </button>
            )}
            <button className="nav" data-keep onClick={cycleTheme}>
              <Icon name="theme" /> {t("Theme")}
              <span className="n">{t(THEME_LABEL[theme])}</span>
            </button>
            <button className="nav" data-keep onClick={cycleLang} title={t("Language")}>
              <Icon name="globe" /> {t("Language")}
              <span className="n">{t(LANG_LABEL[getLocalePref()])}</span>
            </button>
            <button className="nav" onClick={() => setDialog("update")}>
              <Icon name="up" /> {t("Updates")}
              <span className="n">{update?.available ? <span className="upd-dot">{update.latest?.version}</span> : update?.version}</span>
            </button>
            <button className="nav" onClick={() => setDialog("path")} title={t("Where Palka looks for node, npm, bun and the other commands your apps run.")}>
              <Icon name="terminal" /> PATH
            </button>
            <button className="nav" onClick={() => setDialog("keys")}>
              <Icon name="keyboard" /> {t("Shortcuts")}
              <span className="n">
                <kbd className="kbd">?</kbd>
              </span>
            </button>
          </div>
        )}
        <button
          className={`nav prefs-toggle ${prefsOpen ? "on" : ""}`}
          onClick={togglePrefs}
          aria-expanded={prefsOpen}
          aria-controls="side-prefs"
        >
          <Icon name="sliders" /> {t("Settings")}
          <span className="n">{prefsOpen ? <Icon name="x" size={13} /> : tunnel && !tunnel.installed && <span className="dot-warn" title={t("not ready")} />}</span>
        </button>
        </div>
      </aside>

      <section className="list" aria-label={t("App list")}>
        <div className="ph-head">
          <Logo size={32} open={!offline} />
          <div className="grow">
            <b>Palka</b>
            <small className="mono">
              <span className={`lamp ${offline ? "crashed" : "running"}`} style={{ width: 5, height: 5, boxShadow: "none" }} />
              daemon :{location.port || "80"}
            </small>
          </div>
          <button className="act" onClick={() => setPalette(true)} aria-label={t("Search apps or commands")}>
            <Icon name="search" size={18} />
          </button>
          <button className="act go" onClick={() => setDialog("add")} aria-label={t("Add app")}>
            <Icon name="plus" size={18} />
          </button>
        </div>
        <div className="list-top">
          <button className="searchbtn" onClick={() => setPalette(true)}>
            <Icon name="search" />
            <span className="grow ell">{t("Search apps or run a command…")}</span>
            <kbd className="kbd">{MOD}K</kbd>
          </button>
          <button className="btn" onClick={() => setDialog("scan")}>
            <Icon name="folder" /> Scan
          </button>
          <button className="btn pri" onClick={() => setDialog("add")}>
            <Icon name="plus" /> {t("Add app")}
          </button>
        </div>

        {offline && (
          <div className="banner" role="alert">
            <Icon name="alert" />
            <span>
              <b>{t("The daemon is not responding.")}</b> {t("Reconnecting…")}
            </span>
            <button className="btn sm" onClick={() => refresh()}>
              {t("Try now")}
            </button>
          </div>
        )}

        {!offline && update?.available && update.latest && (updateRunning(update.install) || updateDismissed !== update.latest.version) && (
          <div className="banner upd" role="status">
            <Icon name="up" />
            <span>
              {updateRunning(update.install) ? (
                <b>{t("Updating Palka…")}</b>
              ) : update.later ? (
                <>
                  <b>{t("Update waiting")}</b> {t("Palka {version} installs once no app is running.", { version: update.later.version })}
                </>
              ) : (
                <>
                  <b>{t("Update available")}</b> {t("Palka {version} is available.", { version: update.latest.version })}
                </>
              )}
            </span>
            <button className="btn sm" onClick={() => setDialog("update")}>
              {t("Details")}
            </button>
            {!updateRunning(update.install) && (
              <button
                className="act"
                aria-label={t("Hide until the next version")}
                title={t("Hide until the next version")}
                onClick={() => {
                  store.set("lam.updateDismissed", update.latest!.version);
                  setUpdateDismissed(update.latest!.version);
                }}
              >
                <Icon name="x" size={14} />
              </button>
            )}
          </div>
        )}

        {!offline && showAnnouncement(update?.announcement, announceHidden) && (
          <AnnouncementBanner
            a={update!.announcement!}
            onHide={(id) => {
              store.set("lam.announceHidden", id);
              setAnnounceHidden(id);
            }}
          />
        )}

        <div className="list-title">
          <h1 className="ell">{title}</h1>
          <span className="mono">
            {t("{n} registered", { n: apps.length })}{ports.length > 0 && ` · port ${Math.min(...ports)}–${Math.max(...ports)}`}
          </span>
        </div>
        <div className="ph-count">
          {tx("{running} of {n} apps running", { running: <b>{count("running")}</b>, n: apps.length })}
        </div>

        {apps.length > 0 && (
          <div className="health">
            <div className="hbar" aria-hidden="true">
              {(["running", "starting", "crashed", "stopped"] as Status[]).map(
                (s) => byStatus(s) > 0 && <i key={s} className={s} style={{ flex: byStatus(s) }} />,
              )}
            </div>
            <div className="legend">
              <span>
                <span className="lamp running" /> <b>{byStatus("running")}</b> {t("running")}
              </span>
              {byStatus("starting") > 0 && (
                <span>
                  <span className="lamp starting" /> <b>{byStatus("starting")}</b> {t("starting")}
                </span>
              )}
              {byStatus("crashed") > 0 && (
                <span>
                  <span className="lamp crashed" /> <b>{byStatus("crashed")}</b> {t("crashed")}
                </span>
              )}
              <span>
                <span className="lamp stopped" /> <b>{byStatus("stopped")}</b> {t("stopped")}
              </span>
              {onlineCount > 0 && (
                <span className="netc">
                  <Icon name="globe" size={13} /> {t("{n} open to the internet", { n: onlineCount })}
                </span>
              )}
            </div>
          </div>
        )}

        {apps.length > 0 && (
          <div className="chips">
            {filterChips.map(([key, label, n]) => (
              <button key={key} className={`chip ${filter === key ? "on" : key === "online" ? "netc" : ""}`} onClick={() => setFilter(key)}>
                {key === "running" && <span className="lamp running" />}
                {key === "crashed" && <span className="lamp crashed" />}
                {key === "online" && <Icon name="globe" size={14} />}
                {label} <b>{n}</b>
              </button>
            ))}
          </div>
        )}

        <div className="list-scroll">
          {all && apps.length === 0 && (
            <div className="empty">
              <svg width="44" height="44" viewBox="0 0 44 44" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <rect x="4" y="4" width="36" height="36" rx="10" strokeDasharray="4 5" />
                <path d="M22 15v14M15 22h14" />
              </svg>
              <h3>{t("No apps yet")}</h3>
              <p>{t("Scan a projects folder to register them all at once.")}</p>
              <div className="acts">
                <button className="btn pri" onClick={() => setDialog("scan")}>
                  {t("Scan folder")}
                </button>
                <button className="btn" onClick={() => setDialog("add")}>
                  {t("Add manually")}
                </button>
              </div>
            </div>
          )}
          {apps.length > 0 && flat.length === 0 && (
            <p className="blank">
              {t("No apps in this filter.")}{" "}
              <button className="link" onClick={() => setFilter("all")}>
                {t("Show all")}
              </button>
            </p>
          )}
          {sections.map((section) => (
            <div key={section.name}>
              <div className="grp">
                <span className="cap">
                  {section.name || t("No group")}
                  <span className="only-phone"> · {section.apps.length}</span>
                </span>
                <span className="cap">{section.apps.length}</span>
                <button className="mini" title={t("Start all in this group")} aria-label={t("Start all apps in {group}", { group: section.name || t("No group") })} onClick={() => bulk("start", section.name)}>
                  <Icon name="play" size={12} />
                </button>
                <button className="mini" title={t("Stop all in this group")} aria-label={t("Stop all apps in {group}", { group: section.name || t("No group") })} onClick={() => bulk("stop", section.name)}>
                  <Icon name="stop" size={12} />
                </button>
              </div>
              <div className="rows">
                {section.apps.map((app) => {
                  const active = app.status === "running" || app.status === "starting";
                  const h = history.current.get(app.id);
                  return (
                    <div
                      key={app.id}
                      id={`row-${app.id}`}
                      className={`row ${app.status} ${current?.id === app.id ? "sel" : ""} ${app.share ? "online" : ""}`}
                      role="button"
                      tabIndex={0}
                      aria-current={current?.id === app.id}
                      onClick={() => select(app.id, true)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && e.target === e.currentTarget) select(app.id, true);
                      }}
                    >
                      <Fw of={app} />
                      <div style={{ minWidth: 0 }}>
                        <div className="rname">
                          <span className="ell">{app.name}</span>
                          {app.share && <span className="tag">online</span>}
                          {app.deploy && app.deploy.phase !== "idle" && <span className="tag">deploy {app.deploy.pct ?? 0}%</span>}
                        </div>
                        <div className="rsub">
                          <span className={`lamp ${app.status}`} />
                          <span className="ell">
                            {rowSub(app)}
                            <span className="only-phone">
                              {" "}
                              · :{app.port}
                              {app.share ? " · online" : ""}
                            </span>
                          </span>
                        </div>
                      </div>
                      <span className="port">:{app.port}</span>
                      <Spark data={active ? (h?.cpu ?? []) : []} floor={5} color="var(--live)" />
                      <span className="cpu">{app.usage ? `${app.usage.cpu.toFixed(1)}%` : "—"}</span>
                      <button
                        className={`ib ${active ? "" : app.status === "crashed" ? "bad" : "go"}`}
                        title={active ? "Stop" : app.status === "crashed" ? t("Try starting again") : "Start"}
                        aria-label={`${active ? "Stop" : "Start"} ${app.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void toggle(app);
                        }}
                      >
                        <Icon name={active ? "stop" : app.status === "crashed" ? "retry" : "play"} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        <div className="hints">
          <span>
            <kbd className="kbd">↑</kbd>
            <kbd className="kbd">↓</kbd> {t("select")}
          </span>
          <span>
            <kbd className="kbd">S</kbd> start/stop
          </span>
          <span>
            <kbd className="kbd">R</kbd> restart
          </span>
          <span>
            <kbd className="kbd">O</kbd> {t("open")}
          </span>
          <button onClick={() => setDialog("keys")}>
            <kbd className="kbd">?</kbd> {t("all shortcuts")}
          </button>
        </div>
      </section>

      <section className="detail" aria-label={t("App details")}>
        {current ? (
          <Detail
            app={current}
            tunnel={tunnel}
            history={history.current.get(current.id)}
            tab={tab}
            setTab={setTab}
            act={act}
            share={share}
            copy={copy}
            toast={toast}
            refresh={refresh}
            remove={remove}
            back={() => setDetailOpen(false)}
          />
        ) : (
          <p className="blank">{all ? t("Pick an app in the list to see its details and logs.") : offline ? t("Waiting for the daemon…") : t("Loading…")}</p>
        )}
      </section>

      <datalist id="lam-groups">
        {groupNames.map((g) => (
          <option key={g} value={g} />
        ))}
      </datalist>

      {palette && <Palette build={buildPalette} onClose={() => setPalette(false)} />}
      {dialog === "add" && (
        <AddDialog
          onClose={() => setDialog(null)}
          onDone={(app) => {
            setDialog(null);
            setFilter("all");
            setSel(app.id);
            toast("ok", t("{name} added on port {port}", { name: app.name, port: app.port }));
            void refresh();
          }}
        />
      )}
      {dialog === "scan" && (
        <ScanDialog
          onClose={() => setDialog(null)}
          onDone={(n) => {
            setDialog(null);
            toast("ok", t("{n} apps imported", { n }));
            void refresh();
          }}
        />
      )}
      {dialog === "tunnel" && tunnel && <TunnelDialog tunnel={tunnel} onChange={setTunnel} onClose={() => setDialog(null)} />}
      {dialog === "keys" && <KeysDialog onClose={() => setDialog(null)} />}
      {dialog === "path" && <PathDialog onClose={() => setDialog(null)} />}
      {dialog === "update" && (
        <UpdateDialog
          info={update}
          active={(all ?? []).filter((a) => a.status === "running" || a.status === "starting").length}
          onChange={setUpdate}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog && typeof dialog === "object" && (
        <ShareDialog app={dialog.share} onClose={() => setDialog(null)} onConfirm={(remember) => confirmShare(dialog.share, remember)} />
      )}

      <div className="toasts">
        {toasts.map((t) => (
          <Toast key={t.id} toast={t} onClose={() => closeToast(t.id)} />
        ))}
      </div>
    </div>
  );
}

document.documentElement.lang = getLocale();
createRoot(document.getElementById("root")!).render(<Root />);
