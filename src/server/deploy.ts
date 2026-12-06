import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { platform } from "../platform";
import { detectPm, readPackageJson } from "./detect";
import { appendLog } from "./procs";
import { HOME_DIR, type AppConfig, type DeployTarget } from "./registry";
import { connect, FingerprintMismatch, type Remote, type RemoteEntry } from "./remote";
import { getServer, serverPassword, type ServerProfile } from "./servers";
import { formatMsg, LamError, toMsg, type Msg } from "../shared/i18n";
import { E, M, type MsgCode } from "../shared/messages";
import { hasUserPath } from "./shellenv";
import { allowedDot, isSecretFile, loadIgnore, NEVER_DIRS, type Ignore } from "./publicfiles";

/* ───────────────────────── build detection ───────────────────────── */

export interface BuildInfo {
  supported: boolean;
  /** Why this app can't be deployed as static files. */
  reason?: Msg;
  framework?: string;
  /** package.json script, or null when the folder is shipped as-is. */
  script: string | null;
  /** Relative to the app folder. */
  outputDir: string;
  /** Full command shown in the UI. */
  command?: string;
}

function readConfig(dir: string, names: string[]): string {
  for (const name of names) {
    for (const ext of [".js", ".mjs", ".cjs", ".ts", ".mts"]) {
      try {
        return readFileSync(join(dir, name + ext), "utf8");
      } catch {}
    }
  }
  return "";
}

export function detectBuild(app: AppConfig, target?: DeployTarget): BuildInfo {
  const info = detectDefault(app);
  if (target?.outputDir) info.outputDir = target.outputDir.replace(/^\.\/|\/+$/g, "") || ".";
  if (target && target.buildScript !== undefined) info.script = target.buildScript;
  const pm = app.pm ?? "npm";
  info.command = info.script ? `${pm} run ${info.script}` : undefined;
  return info;
}

function detectDefault(app: AppConfig): BuildInfo {
  if (app.kind === "static") return { supported: true, framework: "HTML statis", script: null, outputDir: "." };
  const pkg = readPackageJson(app.path) ?? {};
  const scripts: Record<string, string> = pkg.scripts ?? {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const build = "build" in scripts ? "build" : null;
  const fw = app.framework;
  const unsupported = (code: MsgCode): BuildInfo => ({ supported: false, reason: M(code), framework: fw, script: build, outputDir: "dist" });

  if ("next" in deps) {
    const cfg = readConfig(app.path, ["next.config"]);
    if (!/output\s*:\s*["']export["']/.test(cfg)) {
      return unsupported("deploy.next");
    }
    return { supported: true, framework: fw, script: build, outputDir: "out" };
  }
  if ("@remix-run/dev" in deps) {
    return unsupported("deploy.remix");
  }
  if ("astro" in deps) {
    const cfg = readConfig(app.path, ["astro.config"]);
    if (/output\s*:\s*["'](server|hybrid)["']/.test(cfg) || /adapter\s*:/.test(cfg)) {
      return unsupported("deploy.astro");
    }
    return { supported: true, framework: fw, script: build, outputDir: readOutDir(cfg) ?? "dist" };
  }
  if ("@sveltejs/kit" in deps) {
    if (!("@sveltejs/adapter-static" in deps)) {
      return unsupported("deploy.sveltekit");
    }
    const cfg = readConfig(app.path, ["svelte.config"]);
    return { supported: true, framework: fw, script: build, outputDir: /pages\s*:\s*["']([^"']+)["']/.exec(cfg)?.[1] ?? "build" };
  }
  if ("nuxt" in deps) {
    return { supported: true, framework: fw, script: "generate" in scripts ? "generate" : build, outputDir: ".output/public" };
  }
  if ("gatsby" in deps) return { supported: true, framework: fw, script: build, outputDir: "public" };
  if ("react-scripts" in deps) return { supported: true, framework: fw, script: build, outputDir: "build" };
  if ("vite" in deps) {
    const cfg = readConfig(app.path, ["vite.config"]);
    return { supported: true, framework: fw, script: build, outputDir: readOutDir(cfg) ?? "dist" };
  }
  if (!build) {
    return unsupported("deploy.noBuild");
  }
  const guess = ["dist", "build", "out", "public"].find((d) => existsSync(join(app.path, d))) ?? "dist";
  return { supported: true, framework: fw, script: build, outputDir: guess };
}

const readOutDir = (cfg: string) => /outDir\s*:\s*["']([^"']+)["']/.exec(cfg)?.[1]?.replace(/^\.\/|\/+$/g, "");

/* ───────────────────────── storage ───────────────────────── */

export interface HistoryEntry {
  id: string;
  at: string;
  status: "ok" | "failed" | "cancelled";
  uploaded: number;
  deleted: number;
  bytes: number;
  durationMs: number;
  /** Files still to upload when it stopped. */
  remaining?: number;
  /** Plain text in entries saved before i18n. */
  error?: Msg | string;
  verify?: Verify;
  /** Set when this deploy put back an earlier snapshot: the `at` of that deploy. */
  restoredFrom?: string;
}

interface Manifest {
  /** path → sha256 of what is on the server, as far as we know. */
  files: Record<string, string>;
  remoteDir?: string;
}

const dataDir = (appId: string, targetId: string) => join(HOME_DIR, "deploy", appId, targetId);

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file + ".tmp", JSON.stringify(data, null, 2));
  renameSync(file + ".tmp", file);
}

const readManifest = (a: string, t: string) => readJson<Manifest>(join(dataDir(a, t), "manifest.json"), { files: {} });
const saveManifest = (a: string, t: string, m: Manifest) => writeJson(join(dataDir(a, t), "manifest.json"), m);
export const readHistory = (a: string, t: string) => readJson<HistoryEntry[]>(join(dataDir(a, t), "history.json"), []);
function pushHistory(a: string, t: string, entry: HistoryEntry) {
  writeJson(join(dataDir(a, t), "history.json"), [entry, ...readHistory(a, t)].slice(0, 10));
}

/* ───────────────────────── snapshots ───────────────────────── */

/**
 * Every ok deploy keeps a snapshot of exactly what was uploaded, so the history can
 * put it back. A snapshot is a path → sha256 list; the contents live once per hash
 * in a store shared by all apps and targets (`deploy/blobs/ab/abcd…`).
 */
export const SNAPSHOTS_KEPT = 3;

interface Snapshot {
  id: string;
  at: string;
  remoteDir: string;
  files: Record<string, { hash: string; size: number }>;
}

const BLOBS = () => join(HOME_DIR, "deploy", "blobs");
const blobPath = (hash: string) => join(BLOBS(), hash.slice(0, 2), hash);
const snapDir = (a: string, t: string) => join(dataDir(a, t), "snapshots");
const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;

function listSnapshots(a: string, t: string): Snapshot[] {
  const dir = snapDir(a, t);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .map((n) => readJson<Snapshot | null>(join(dir, n), null))
    .filter((s): s is Snapshot => !!s && typeof s.files === "object")
    .sort((x, y) => y.at.localeCompare(x.at));
}

function readSnapshot(a: string, t: string, id: string): Snapshot | null {
  if (!SAFE_ID.test(id)) return null;
  return readJson<Snapshot | null>(join(snapDir(a, t), `${id}.json`), null);
}

/** Copies the uploaded files into the store. Any file that changed since the preview means no snapshot. */
function saveSnapshot(a: string, t: string, id: string, root: string, files: OutFile[], remoteDir: string): boolean {
  for (const f of files) {
    const dest = blobPath(f.hash);
    if (existsSync(dest)) continue;
    const data = readFileSync(join(root, f.path));
    if (createHash("sha256").update(data).digest("hex") !== f.hash) return false;
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest + ".tmp", data);
    renameSync(dest + ".tmp", dest);
  }
  const snap: Snapshot = { id, at: new Date().toISOString(), remoteDir, files: {} };
  for (const f of files) snap.files[f.path] = { hash: f.hash, size: f.size };
  writeJson(join(snapDir(a, t), `${id}.json`), snap);
  return true;
}

/** Every snapshot file under deploy/<app>/<target>/snapshots, for all apps. */
function allSnapshotFiles(): string[] {
  const root = join(HOME_DIR, "deploy");
  const out: string[] = [];
  if (!existsSync(root)) return out;
  for (const a of readdirSync(root, { withFileTypes: true })) {
    if (!a.isDirectory() || a.name === "blobs") continue;
    for (const t of readdirSync(join(root, a.name), { withFileTypes: true })) {
      const dir = join(root, a.name, t.name, "snapshots");
      if (!t.isDirectory() || !existsSync(dir)) continue;
      for (const n of readdirSync(dir)) if (n.endsWith(".json")) out.push(join(dir, n));
    }
  }
  return out;
}

/** Removes stored contents no snapshot refers to any more. */
function sweepBlobs() {
  const used = new Set<string>();
  for (const file of allSnapshotFiles()) {
    const s = readJson<Snapshot | null>(file, null);
    for (const f of Object.values(s?.files ?? {})) used.add(f.hash);
  }
  const root = BLOBS();
  if (!existsSync(root)) return;
  for (const d of readdirSync(root)) {
    const dir = join(root, d);
    for (const n of readdirSync(dir)) if (!used.has(n.replace(/\.tmp$/, ""))) rmSync(join(dir, n), { force: true });
    if (!readdirSync(dir).length) rmSync(dir, { recursive: true, force: true });
  }
}

/** Keeps the newest SNAPSHOTS_KEPT snapshots of a target, then drops unused contents. */
function pruneSnapshots(a: string, t: string) {
  for (const s of listSnapshots(a, t).slice(SNAPSHOTS_KEPT)) rmSync(join(snapDir(a, t), `${s.id}.json`), { force: true });
  sweepBlobs();
}

/** Deletes one snapshot of a target, or all of them. */
export function deleteSnapshots(a: string, t: string, id?: string) {
  if (![a, t].every((x) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(x))) return;
  if (id) {
    if (!SAFE_ID.test(id)) return;
    rmSync(join(snapDir(a, t), `${id}.json`), { force: true });
  } else rmSync(snapDir(a, t), { recursive: true, force: true });
  sweepBlobs();
}

/** Real disk use of a target's snapshots: each stored content counted once. */
function snapshotUsage(a: string, t: string) {
  const snaps = listSnapshots(a, t);
  const seen = new Map<string, number>();
  for (const s of snaps) for (const f of Object.values(s.files)) seen.set(f.hash, f.size);
  let bytes = 0;
  for (const size of seen.values()) bytes += size;
  return { ids: snaps.map((s) => s.id), count: snaps.length, bytes };
}

/** Disk use of the whole store, shared by every app and target. */
export function storeBytes(): number {
  const root = BLOBS();
  let n = 0;
  if (!existsSync(root)) return 0;
  for (const d of readdirSync(root)) for (const f of readdirSync(join(root, d))) n += statSync(join(root, d, f)).size;
  return n;
}

/** Writes a snapshot back out as a folder, to go through the normal preview and deploy. */
function materialize(snap: Snapshot, dest: string) {
  rmSync(dest, { recursive: true, force: true });
  const resolvedDest = resolve(dest);
  for (const [path, f] of Object.entries(snap.files)) {
    const src = blobPath(f.hash);
    if (!existsSync(src)) throw E("deploy.snapshotMissing");
    const out = resolve(dest, path);
    if (!out.startsWith(resolvedDest + sep)) throw E("deploy.snapshotMissing");
    mkdirSync(dirname(out), { recursive: true });
    copyFileSync(src, out);
  }
}

const restoreRoot = (a: string, t: string) => join(dataDir(a, t), "restore");

/** Restore folders a running deploy still reads from. */
const restoresInUse = new Set<string>();

/** Drops restore folders whose preview expired or whose deploy ended. */
function sweepRestores(a: string, t: string) {
  const dir = restoreRoot(a, t);
  if (!existsSync(dir)) return;
  for (const n of readdirSync(dir)) {
    const full = join(dir, n);
    const p = plans.get(n);
    if (restoresInUse.has(full) || (p && Date.now() - p.createdAt <= PLAN_TTL)) continue;
    rmSync(full, { recursive: true, force: true });
  }
}

/* ───────────────────────── output walk ───────────────────────── */

export interface OutFile {
  path: string;
  size: number;
  hash: string;
}

interface Walk {
  files: OutFile[];
  /** Files that must never be uploaded (.env, .git…) — deploy stops. */
  blocked: string[];
  /** Silently left out (source maps, .DS_Store, excluded patterns). */
  skipped: number;
  /** Restore only: files of the snapshot that today's safety list or .palkaignore keep off the server. */
  withheld: string[];
}

interface WalkOpts {
  asIs: boolean;
  includeMaps?: boolean;
  exclude?: string[];
  /** The project's .palkaignore, and where `root` sits inside the project ("" or "dist/"). */
  ignore?: Ignore;
  prefix?: string;
  /** Restore: leave out what today's rules refuse, by name, instead of blocking. */
  withhold?: boolean;
}

function walkOutput(root: string, opts: WalkOpts): Walk {
  const out: Walk = { files: [], blocked: [], skipped: 0, withheld: [] };
  const globs = (opts.exclude ?? []).filter(Boolean).map((g) => new Bun.Glob(g));
  const ignored = (path: string, dir: boolean) => !!opts.ignore?.((opts.prefix ?? "") + path, dir);
  const visit = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.name === ".DS_Store" || globs.some((g) => g.match(path))) {
        out.skipped++;
        continue;
      }
      const dot = entry.name.startsWith(".") && !allowedDot(path + (entry.isDirectory() ? "/" : ""));
      if (
        opts.withhold &&
        (ignored(path, entry.isDirectory()) ||
          (entry.isDirectory() ? dot || NEVER_DIRS.has(entry.name) : (dot || isSecretFile(path)) && entry.isFile()))
      ) {
        out.withheld.push(path + (entry.isDirectory() ? "/" : ""));
        continue;
      }
      if (ignored(path, entry.isDirectory())) {
        out.skipped++;
        continue;
      }
      if (entry.isDirectory()) {
        if (opts.asIs && (NEVER_DIRS.has(entry.name) || dot)) {
          out.skipped++;
          continue;
        }
        if (dot) {
          out.blocked.push(path + "/");
          continue;
        }
        visit(full, path);
        continue;
      }
      if (!entry.isFile()) continue;
      if (dot || isSecretFile(path)) {
        // A static folder shipped as-is is a source folder: skip dotfiles quietly.
        // In build output a stray .env, key or database dump is a mistake worth stopping for.
        if (opts.asIs) out.skipped++;
        else out.blocked.push(path);
        continue;
      }
      if (!opts.includeMaps && entry.name.endsWith(".map")) {
        out.skipped++;
        continue;
      }
      const data = readFileSync(full);
      out.files.push({ path, size: data.length, hash: createHash("sha256").update(data).digest("hex") });
    }
  };
  visit(root, "");
  out.files.sort((a, b) => a.path.localeCompare(b.path));
  out.withheld.sort();
  return out;
}

const signature = (files: OutFile[]) =>
  createHash("sha256")
    .update(files.map((f) => `${f.path}:${f.hash}`).join("\n"))
    .digest("hex");

/* ───────────────────────── secret scan ───────────────────────── */

export interface PublicVar {
  name: string;
  /** First and last characters only. */
  masked: string;
  files: string[];
  /** The name suggests a secret even though the prefix makes it public. */
  danger: boolean;
}

export interface Finding {
  /** Message code naming what was found. */
  kind: MsgCode;
  file: string;
  /** .env variable name, for leaked values. */
  name?: string;
}

const PUBLIC_PREFIX = /^(VITE_|REACT_APP_|NEXT_PUBLIC_|PUBLIC_|GATSBY_|NUXT_PUBLIC_)/;
const DANGER_NAME = /SECRET|PRIVATE|PASSWORD|PASSWD|SERVICE_ROLE|ADMIN_KEY/i;
const TEXT_EXT = /\.(html?|js|mjs|cjs|css|json|txt|xml|svg|map|webmanifest)$/i;
const PATTERNS: [kind: MsgCode, re: RegExp][] = [
  ["finding.stripe", /\bsk_live_[0-9a-zA-Z]{16,}/],
  ["finding.aws", /\bAKIA[0-9A-Z]{16}\b/],
  ["finding.pem", /-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ["finding.github", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["finding.slack", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
];

function parseEnv(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    vars[m[1]!] = value;
  }
  return vars;
}

/** .env files a production build reads, in Vite/Next/CRA order. */
const ENV_FILES = [".env", ".env.local", ".env.production", ".env.production.local"];

export const envFiles = (app: AppConfig) => ENV_FILES.filter((f) => existsSync(join(app.path, f)));

function loadEnv(app: AppConfig): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const f of envFiles(app)) Object.assign(vars, parseEnv(readFileSync(join(app.path, f), "utf8")));
  return vars;
}

const mask = (v: string) => (v.length <= 10 ? "•".repeat(6) : `${v.slice(0, 4)}…${v.slice(-3)}`);

function isServiceRoleJwt(token: string): boolean {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
    return payload?.role === "service_role";
  } catch {
    return false;
  }
}

function scan(root: string, files: OutFile[], env: Record<string, string>) {
  const findings: Finding[] = [];
  const publicVars = new Map<string, PublicVar>();
  // Short values ("true", "3000") would match everywhere; only look for real tokens.
  const candidates = Object.entries(env).filter(([, v]) => v.length >= 8);
  for (const f of files) {
    if (!TEXT_EXT.test(f.path) || f.size > 8_000_000) continue;
    const text = readFileSync(join(root, f.path), "utf8");
    for (const [kind, re] of PATTERNS) if (re.test(text)) findings.push({ kind, file: f.path });
    for (const m of text.matchAll(/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g)) {
      if (isServiceRoleJwt(m[0])) {
        findings.push({ kind: "finding.supabase", file: f.path });
        break;
      }
    }
    for (const [name, value] of candidates) {
      if (!text.includes(value)) continue;
      if (PUBLIC_PREFIX.test(name)) {
        const v = publicVars.get(name) ?? { name, masked: mask(value), files: [], danger: DANGER_NAME.test(name) };
        if (v.files.length < 5) v.files.push(f.path);
        publicVars.set(name, v);
      } else {
        findings.push({ kind: "finding.envLeak", file: f.path, name });
      }
    }
  }
  return { findings, publicVars: [...publicVars.values()].sort((a, b) => Number(b.danger) - Number(a.danger)) };
}

/** A site under a subpath breaks when the build still points at "/assets". */
function basePathWarning(root: string, siteUrl?: string): Msg | undefined {
  if (!siteUrl) return;
  let path: string;
  try {
    path = new URL(siteUrl).pathname.replace(/\/+$/, "");
  } catch {
    return;
  }
  if (!path) return;
  const index = join(root, "index.html");
  if (!existsSync(index)) return;
  const html = readFileSync(index, "utf8");
  const refs = [...html.matchAll(/(?:src|href)=["'](\/[^/"'][^"']*)["']/g)].map((m) => m[1]!);
  if (refs.some((r) => !r.startsWith(path + "/"))) {
    return M("warn.basePath", { path, ref: refs[0]! });
  }
}

/* ───────────────────────── remote checks ───────────────────────── */

const WP_MARKERS = ["wp-config.php", "wp-content", "wp-admin", "wp-includes"];

export function classifyFolder(entries: RemoteEntry[]): "empty" | "files" | "wordpress" | "app" {
  const names = new Set(entries.map((e) => e.name));
  if (WP_MARKERS.some((m) => names.has(m))) return "wordpress";
  if (names.has(".env") || names.has("artisan") || names.has("composer.json")) return "app";
  const meaningful = entries.filter((e) => !["cgi-bin", ".well-known", ".htaccess", ".ftpquota"].includes(e.name));
  return meaningful.length ? "files" : "empty";
}

/** Turns "public_html" or "~/x" into an absolute path under the login folder. */
export function resolveRemote(dir: string, home: string): string {
  const d = dir.trim().replace(/^~(?=\/|$)/, home);
  return posix.normalize(d.startsWith("/") ? d : posix.join(home, d)).replace(/\/+$/, "") || "/";
}

/** Folders a hosting account's home holds (cPanel, DirectAdmin, Plesk), next to its web roots. */
const ACCOUNT_MARKERS = ["public_html", "private_html", "domains", "public_ftp", "httpdocs", "mail", ".cpanel", ".softaculous"];

/**
 * Why `dir` must not be a deploy destination, or null when it may be.
 * The filesystem root is refused unless it is the login folder (an FTP jail).
 * The login folder itself is fine when the FTP account is locked to a web root
 * (it holds cgi-bin and site files), and refused when it is the home of the
 * whole hosting account (it holds public_html, domains, mail, …).
 */
export function rootReason(dir: string, home: string, entries: RemoteEntry[]): "root" | "account" | null {
  const h = home.replace(/\/+$/, "") || "/";
  if (dir === "/" && h !== "/") return "root";
  if (dir !== h) return null;
  const names = new Set(entries.map((e) => e.name));
  return ACCOUNT_MARKERS.some((m) => names.has(m)) ? "account" : null;
}

/* ───────────────────────── state ───────────────────────── */

export type Phase = "idle" | "building" | "checking" | "uploading" | "verifying";

export interface DeployState {
  phase: Phase;
  targetId?: string;
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  current?: string;
  startedAt?: number;
  cancel?: boolean;
}

const states = new Map<string, DeployState>();
const idle = (): DeployState => ({ phase: "idle", done: 0, total: 0, bytesDone: 0, bytesTotal: 0 });
export const getState = (appId: string) => states.get(appId) ?? idle();
const busy = (appId: string) => getState(appId).phase !== "idle";

const dlog = (appId: string, text: string) => appendLog(appId, `[deploy] ${text}`);

/* ───────────────────────── build ───────────────────────── */

function runBuild(app: AppConfig, script: string): Promise<void> {
  const pm = app.pm ?? detectPm(app.path);
  const command = `${pm} run ${script}`;
  dlog(app.id, `$ ${command}`);
  return new Promise((resolve, reject) => {
    const child = platform.spawnShell(command, {
      cwd: app.path,
      env: { ...process.env, NODE_ENV: "production", FORCE_COLOR: "0", CI: "1" },
      useLoginShell: !hasUserPath(),
    });
    let last = "";
    const pipe = (s: NodeJS.ReadableStream | null) => {
      let rest = "";
      s?.on("data", (c: Buffer) => {
        const parts = (rest + c.toString("utf8")).split(/\r?\n/);
        rest = parts.pop() ?? "";
        for (const p of parts) {
          appendLog(app.id, p);
          if (p.trim()) last = p.trim();
        }
      });
      s?.on("end", () => rest && appendLog(app.id, rest));
    };
    pipe(child.stdout);
    pipe(child.stderr);
    child.once("error", (e) => reject(E("deploy.buildSpawn", { error: e.message })));
    child.once("close", (code) =>
      code === 0
        ? resolve()
        : reject(last ? E("deploy.buildFailedOut", { code: String(code), output: last.slice(0, 160) }) : E("deploy.buildFailed", { code: String(code) })),
    );
  });
}

/* ───────────────────────── plan ───────────────────────── */

export interface Plan {
  id: string;
  appId: string;
  targetId: string;
  createdAt: number;
  signature: string;
  outputDir: string;
  remoteDir: string;
  files: OutFile[];
  added: string[];
  changed: string[];
  deleted: string[];
  uploadBytes: number;
  totalBytes: number;
  skipped: number;
  firstDeploy: boolean;
  /** What is already in the remote folder on a first deploy. */
  folder: "empty" | "files" | "wordpress" | "app";
  folderCount: number;
  /** "overwrite" = tick a box; "type" = type the folder name. */
  ack: "none" | "overwrite" | "type";
  publicVars: PublicVar[];
  findings: Finding[];
  blocked: string[];
  /** Restore only: snapshot files left out under today's rules. */
  withheld: string[];
  warnings: Msg[];
  fingerprint?: string;
  /** Set when this plan puts back a snapshot instead of the current build. */
  restore?: { id: string; at: string };
  /** Folder the files are read from; a restore folder for a snapshot. */
  root: string;
}

const plans = new Map<string, Plan>();
const PLAN_TTL = 10 * 60_000;

function requireTarget(app: AppConfig, targetId: string) {
  const target = app.deployTargets?.find((t) => t.id === targetId);
  if (!target) throw E("deploy.targetMissing");
  const server = getServer(target.serverId);
  if (!server) throw E("deploy.serverGone");
  return { target, server };
}

async function open(server: ServerProfile): Promise<Remote> {
  return connect(server, await serverPassword(server.id));
}

/**
 * A snapshot keeps the target settings of its day (exclude list, source maps), but not
 * what Palka has learned to keep private since: today's safety list and .palkaignore
 * still apply, so a rollback never puts a dump or backup back online.
 */
const walkOpts = (app: AppConfig, info: BuildInfo, target: DeployTarget, restore: boolean): WalkOpts => {
  const ignore = loadIgnore(app.path);
  const prefix = !info.outputDir || info.outputDir === "." ? "" : `${info.outputDir.replace(/\/+$/, "")}/`;
  return restore
    ? { asIs: false, includeMaps: true, exclude: [], ignore, prefix, withhold: true }
    : { asIs: info.script === null, includeMaps: target.includeMaps, exclude: target.exclude, ignore, prefix };
};

export async function makePlan(app: AppConfig, targetId: string, opts: { build: boolean; snapshotId?: string }): Promise<Plan> {
  if (busy(app.id)) throw E("deploy.busy");
  const { target, server } = requireTarget(app, targetId);
  const info = detectBuild(app, target);
  const snap = opts.snapshotId ? readSnapshot(app.id, targetId, opts.snapshotId) : null;
  if (opts.snapshotId && !snap) throw E("deploy.snapshotMissing");
  if (!snap && !info.supported) throw new LamError(info.reason!.code, info.reason!.params);
  const planId = crypto.randomUUID();
  const state: DeployState = { ...idle(), targetId, startedAt: Date.now() };
  states.set(app.id, state);
  try {
    sweepRestores(app.id, targetId);
    if (!snap && opts.build && info.script) {
      state.phase = "building";
      dlog(app.id, `Building for ${target.name}…`);
      await runBuild(app, info.script);
    }
    state.phase = "checking";
    let root = info.outputDir === "." ? app.path : join(app.path, info.outputDir);
    if (snap) {
      root = join(restoreRoot(app.id, targetId), planId);
      materialize(snap, root);
      dlog(app.id, `Restoring the deploy of ${snap.at} for ${target.name}`);
    } else if (!existsSync(root) || !statSync(root).isDirectory()) {
      throw E("deploy.noOutput", { dir: info.outputDir });
    }
    const walk = walkOutput(root, walkOpts(app, info, target, !!snap));
    if (!walk.files.length) throw E("deploy.emptyOutput", { dir: info.outputDir });
    const { findings, publicVars } = scan(root, walk.files, loadEnv(app));

    const warnings: Msg[] = [];
    const base = basePathWarning(root, target.siteUrl);
    if (base) warnings.push(base);
    if (!snap && info.script === null && !walk.files.some((f) => f.path === "index.html")) {
      warnings.push(M("warn.noIndex"));
    }
    if (server.protocol === "ftp") {
      warnings.push(M("warn.plainFtp"));
    }

    // Look at the server before deciding anything.
    const remote = await open(server);
    let remoteDir: string;
    let entries: RemoteEntry[] = [];
    try {
      const home = await remote.home();
      remoteDir = resolveRemote(target.remoteDir, home);
      entries = await remote.list(remoteDir).catch(() => []);
      if (rootReason(remoteDir, home, entries)) throw E("deploy.rootFolder", { dir: remoteDir });
    } finally {
      await remote.close();
    }

    const manifest = readManifest(app.id, targetId);
    const firstDeploy = !Object.keys(manifest.files).length || manifest.remoteDir !== remoteDir;
    const known = firstDeploy ? {} : manifest.files;
    const added: string[] = [];
    const changed: string[] = [];
    for (const f of walk.files) {
      if (!(f.path in known)) added.push(f.path);
      else if (known[f.path] !== f.hash) changed.push(f.path);
    }
    const current = new Set(walk.files.map((f) => f.path));
    // Only files this app uploaded earlier are ever deleted.
    const deleted = Object.keys(known).filter((p) => !current.has(p));
    const upload = new Set([...added, ...changed]);

    if (snap) {
      // Only files come back. A server app may have migrated its database since.
      const top = [...new Set(walk.files.map((f) => f.path.split("/")[0]!))].map((name) => ({ name, dir: false, size: 0 }));
      if (classifyFolder(entries) === "app" || classifyFolder(top) === "app") warnings.unshift(M("warn.restoreDb"));
    }
    const folder = firstDeploy ? classifyFolder(entries) : "empty";
    const plan: Plan = {
      id: planId,
      appId: app.id,
      targetId,
      createdAt: Date.now(),
      signature: signature(walk.files),
      outputDir: info.outputDir,
      remoteDir,
      files: walk.files,
      added,
      changed,
      deleted,
      uploadBytes: walk.files.filter((f) => upload.has(f.path)).reduce((n, f) => n + f.size, 0),
      totalBytes: walk.files.reduce((n, f) => n + f.size, 0),
      skipped: walk.skipped,
      firstDeploy,
      folder,
      folderCount: entries.length,
      ack: folder === "wordpress" || folder === "app" ? "type" : folder === "files" ? "overwrite" : "none",
      publicVars,
      findings,
      blocked: walk.blocked,
      withheld: walk.withheld,
      warnings,
      restore: snap ? { id: snap.id, at: snap.at } : undefined,
      root,
    };
    plans.set(plan.id, plan);
    for (const [id, p] of plans) if (Date.now() - p.createdAt > PLAN_TTL) plans.delete(id);
    dlog(
      app.id,
      `Preview ${target.name}: ${added.length} new, ${changed.length} changed, ${deleted.length} deleted` +
        (publicVars.length ? ` · public variables: ${publicVars.map((v) => v.name).join(", ")}` : ""),
    );
    return plan;
  } catch (err: any) {
    if (snap) rmSync(join(restoreRoot(app.id, targetId), planId), { recursive: true, force: true });
    if (err instanceof FingerprintMismatch) dlog(app.id, "Server fingerprint mismatch, deploy stopped");
    dlog(app.id, `Failed: ${err.message}`);
    throw err;
  } finally {
    states.delete(app.id);
  }
}

/* ───────────────────────── run ───────────────────────── */

export interface Ack {
  overwrite?: boolean;
  typed?: string;
  publicVars?: boolean;
}

export function startRun(app: AppConfig, planId: string, ack: Ack) {
  const plan = plans.get(planId);
  if (!plan || plan.appId !== app.id) throw E("deploy.planExpired");
  if (Date.now() - plan.createdAt > PLAN_TTL) {
    plans.delete(planId);
    throw E("deploy.planOld");
  }
  if (busy(app.id)) throw E("deploy.busy");
  if (plan.findings.length || plan.blocked.length) {
    throw E("deploy.secrets");
  }
  if (plan.publicVars.some((v) => v.danger) && !ack.publicVars) {
    throw E("deploy.ackPublic");
  }
  if (plan.ack === "overwrite" && !ack.overwrite) throw E("deploy.ackOverwrite");
  if (plan.ack === "type" && ack.typed?.trim() !== posix.basename(plan.remoteDir)) {
    throw E("deploy.ackType", { name: posix.basename(plan.remoteDir) });
  }
  const { target, server } = requireTarget(app, plan.targetId);
  const info = detectBuild(app, target);
  const root = plan.root;
  // The build folder may have changed since the preview; never upload what wasn't shown.
  const now = existsSync(root) ? walkOutput(root, walkOpts(app, info, target, !!plan.restore)) : { files: [] };
  if (signature(now.files) !== plan.signature) {
    plans.delete(planId);
    throw E("deploy.changed");
  }
  plans.delete(planId);

  const upload = new Set([...plan.added, ...plan.changed]);
  // Assets first, then pages, then JSON and signature files at the top level: visitors
  // never get HTML, or a manifest such as Palka's latest.json, that points at files not
  // uploaded yet. The sort is stable, so each group keeps its alphabetical order.
  const rank = (path: string) => (!path.includes("/") && /\.(json|sig)$/i.test(path) ? 2 : /\.html?$/i.test(path) ? 1 : 0);
  const queue = plan.files.filter((f) => upload.has(f.path)).sort((a, b) => rank(a.path) - rank(b.path));
  const state: DeployState = {
    phase: "uploading",
    targetId: plan.targetId,
    done: 0,
    total: queue.length + plan.deleted.length,
    bytesDone: 0,
    bytesTotal: plan.uploadBytes,
    startedAt: Date.now(),
  };
  states.set(app.id, state);
  if (plan.restore) restoresInUse.add(root);
  void execute(app, target, server, plan, root, queue, state).finally(() => {
    if (!plan.restore) return;
    restoresInUse.delete(root);
    rmSync(root, { recursive: true, force: true });
  });
  return state;
}

/**
 * Folders the deleted files leave behind, deepest first. Only the folders those files
 * sat in and their parents, never the target folder itself or one the release still
 * uses, and each goes only if the server finds it empty. A folder that stays (other
 * files in it, no permission) is no error.
 */
async function removeEmptiedDirs(remote: Remote, plan: Plan): Promise<number> {
  const ancestors = (path: string) => {
    const out: string[] = [];
    for (let d = posix.dirname(path); d !== "." && d !== "/" && d !== ""; d = posix.dirname(d)) out.push(d);
    return out;
  };
  const used = new Set(plan.files.flatMap((f) => ancestors(f.path)));
  const candidates = [...new Set(plan.deleted.flatMap(ancestors))].filter((d) => !used.has(d));
  candidates.sort((a, b) => b.split("/").length - a.split("/").length || a.localeCompare(b));
  let removed = 0;
  for (const dir of candidates) if (await remote.removeDirIfEmpty(posix.join(plan.remoteDir, dir))) removed++;
  return removed;
}

export function cancel(appId: string) {
  const s = states.get(appId);
  if (s && s.phase === "uploading") s.cancel = true;
}

async function execute(
  app: AppConfig,
  target: DeployTarget,
  server: ServerProfile,
  plan: Plan,
  root: string,
  queue: OutFile[],
  state: DeployState,
) {
  const started = Date.now();
  const manifest = readManifest(app.id, plan.targetId);
  if (manifest.remoteDir !== plan.remoteDir) {
    manifest.files = {};
    manifest.remoteDir = plan.remoteDir;
  }
  let uploaded = 0;
  let deleted = 0;
  let remote: Remote | undefined;
  const finish = (status: HistoryEntry["status"], extra: Partial<HistoryEntry> = {}) => {
    saveManifest(app.id, plan.targetId, manifest);
    pushHistory(app.id, plan.targetId, {
      id: plan.id,
      at: new Date().toISOString(),
      status,
      uploaded,
      deleted,
      bytes: state.bytesDone,
      durationMs: Date.now() - started,
      restoredFrom: plan.restore?.at,
      ...extra,
    });
    if (status === "ok") {
      try {
        if (saveSnapshot(app.id, plan.targetId, plan.id, root, plan.files, plan.remoteDir)) pruneSnapshots(app.id, plan.targetId);
        else dlog(app.id, "Snapshot skipped: files changed during the deploy");
      } catch (err: any) {
        dlog(app.id, `Snapshot failed: ${err?.message ?? err}`);
      }
    }
    states.delete(app.id);
  };
  try {
    dlog(app.id, `Uploading ${queue.length} files to ${server.user}@${server.host}:${plan.remoteDir}`);
    remote = await open(server);
    const dirs = new Set<string>();
    const ensure = async (dir: string) => {
      if (dirs.has(dir)) return;
      await remote!.ensureDir(dir);
      dirs.add(dir);
    };
    await ensure(plan.remoteDir);
    let sinceSave = 0;
    for (const f of queue) {
      if (state.cancel) {
        dlog(app.id, `Cancelled after ${uploaded} files`);
        return finish("cancelled", { remaining: queue.length - uploaded + plan.deleted.length });
      }
      state.current = f.path;
      const dest = posix.join(plan.remoteDir, f.path);
      await ensure(posix.dirname(dest));
      await remote.put(join(root, f.path), dest);
      manifest.files[f.path] = f.hash;
      uploaded++;
      state.done++;
      state.bytesDone += f.size;
      if (++sinceSave >= 25) {
        saveManifest(app.id, plan.targetId, manifest);
        sinceSave = 0;
      }
    }
    for (const path of plan.deleted) {
      if (state.cancel) return finish("cancelled", { remaining: plan.deleted.length - deleted });
      state.current = path;
      await remote.remove(posix.join(plan.remoteDir, path));
      delete manifest.files[path];
      deleted++;
      state.done++;
    }
    const emptied = await removeEmptiedDirs(remote, plan);
    if (emptied) dlog(app.id, `Removed ${emptied} empty folder${emptied === 1 ? "" : "s"}`);
    await remote.close();
    remote = undefined;
    state.current = undefined;
    let verify: Verify | undefined;
    if (target.siteUrl) {
      state.phase = "verifying";
      verify = await verifySite(target.siteUrl, root);
      dlog(app.id, `Verify ${target.siteUrl}: ${verify.ok ? "OK" : formatMsg(verify.message, "en")}`);
    }
    dlog(app.id, `Done: ${uploaded} uploaded, ${deleted} deleted, ${((Date.now() - started) / 1000).toFixed(1)} s`);
    finish("ok", { verify });
  } catch (err: any) {
    const message = err?.message ?? String(err);
    dlog(app.id, `Failed at ${state.current ?? "connection"}: ${message}`);
    await remote?.close();
    finish("failed", { error: toMsg(err), remaining: queue.length - uploaded + plan.deleted.length - deleted });
  }
}

/* ───────────────────────── verify ───────────────────────── */

export interface Verify {
  ok: boolean;
  status?: number;
  /** Served index.html is byte-identical to the local one. */
  matches?: boolean;
  asset?: { path: string; status: number };
  /** Plain text in entries saved before i18n. */
  message?: Msg | string;
}

async function verifySite(siteUrl: string, root: string): Promise<Verify> {
  const get = (url: string) =>
    fetch(url, { signal: AbortSignal.timeout(10_000), headers: { "Cache-Control": "no-cache" }, redirect: "follow" });
  try {
    const res = await get(siteUrl);
    const body = await res.text();
    if (res.status !== 200) return { ok: false, status: res.status, message: M("verify.http", { status: res.status }) };
    const localFile = join(root, "index.html");
    const local = existsSync(localFile) ? readFileSync(localFile, "utf8") : undefined;
    const matches = local !== undefined ? local === body : undefined;
    const ref = /(?:src|href)=["']([^"'#?]+\.(?:js|css))["']/.exec(local ?? body)?.[1];
    let asset: Verify["asset"];
    if (ref && !/^https?:|^\/\//.test(ref)) {
      const url = new URL(ref, siteUrl.endsWith("/") ? siteUrl : siteUrl + "/").toString();
      const a = await get(url).catch(() => null);
      asset = { path: ref, status: a?.status ?? 0 };
      await a?.body?.cancel();
      if (asset.status !== 200) {
        return { ok: false, status: 200, matches, asset, message: asset.status ? M("verify.asset", { ref, status: asset.status }) : M("verify.assetFailed", { ref }) };
      }
    }
    return {
      ok: true,
      status: 200,
      matches,
      asset,
      message: matches === false ? M("verify.differs") : undefined,
    };
  } catch (err: any) {
    return { ok: false, message: M("verify.unreachable", { error: String(err?.message ?? err) }) };
  }
}

/* ───────────────────────── summary ───────────────────────── */

function outputStats(root: string) {
  if (!existsSync(root)) return null;
  let files = 0;
  let bytes = 0;
  let mtime = 0;
  const visit = (dir: string, depth: number) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".DS_Store" || e.name === "node_modules" || e.name === ".git") continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 12) visit(full, depth + 1);
      } else if (e.isFile()) {
        const s = statSync(full);
        files++;
        bytes += s.size;
        mtime = Math.max(mtime, s.mtimeMs);
      }
    }
  };
  visit(root, 0);
  return { files, bytes, builtAt: mtime ? new Date(mtime).toISOString() : undefined };
}

const SOURCE_SKIP = new Set(["node_modules", ".git", "dist", "build", "out", ".output", ".next", ".nuxt", ".svelte-kit", ".astro", ".cache", "coverage"]);

/** Newest mtime among source files, capped so huge repos stay cheap. */
function sourceMtime(app: AppConfig, outputDir: string): number {
  let newest = 0;
  let seen = 0;
  const visit = (dir: string, rel: string, depth: number) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (++seen > 6000) return;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (SOURCE_SKIP.has(e.name) || path === outputDir || e.name === ".DS_Store") continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 8) visit(full, path, depth + 1);
      } else if (e.isFile()) newest = Math.max(newest, statSync(full).mtimeMs);
    }
  };
  try {
    visit(app.path, "", 0);
  } catch {}
  return newest;
}

export function summary(app: AppConfig) {
  const targets = (app.deployTargets ?? []).map((t) => {
    const server = getServer(t.serverId);
    const history = readHistory(app.id, t.id);
    const lastOk = history.find((h) => h.status === "ok");
    const info = detectBuild(app, t);
    const snapshots = snapshotUsage(app.id, t.id);
    return {
      ...t,
      snapshots,
      server: server ? { id: server.id, name: server.name, protocol: server.protocol, host: server.host, user: server.user } : null,
      history,
      lastOk: lastOk?.at,
      sourceChanged: lastOk ? sourceMtime(app, info.outputDir) > Date.parse(lastOk.at) : false,
      build: info,
    };
  });
  const def = targets.find((t) => t.isDefault) ?? targets[0];
  const build = detectBuild(app, def);
  const root = build.outputDir === "." ? app.path : join(app.path, build.outputDir);
  return {
    targets,
    build,
    output: build.supported ? outputStats(root) : null,
    envFiles: envFiles(app),
    state: getState(app.id),
  };
}

/** Compact status for the app list: progress while running, else the newest result. */
export function listStatus(app: AppConfig) {
  const state = states.get(app.id);
  if (state) {
    const pct = state.bytesTotal ? Math.round((state.bytesDone / state.bytesTotal) * 100) : 0;
    return { phase: state.phase, pct, targetId: state.targetId };
  }
  let last: (HistoryEntry & { targetId: string }) | undefined;
  for (const t of app.deployTargets ?? []) {
    const h = readHistory(app.id, t.id)[0];
    if (h && (!last || h.at > last.at)) last = { ...h, targetId: t.id };
  }
  return last ? { phase: "idle" as const, last: { status: last.status, at: last.at, targetId: last.targetId } } : undefined;
}

export const folderName = (dir: string) => basename(dir);
