/**
 * Updates for Palka.app (macOS) and Palka Windows install folder (Windows).
 *
 * Uses latest.json + latest.json.sig (Ed25519 signature over exact manifest bytes).
 * On Windows, running .exe binaries are file-locked, so updates extract to staging
 * and spawn a detached PowerShell helper that waits for exit, swaps files, starts
 * the new daemon, verifies /api/health, and rolls back if startup fails.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import pkg from "../../package.json";
import { platform } from "../platform";
import { announcementActive, parseAnnouncement, type Announcement } from "../shared/announcement";
import { DAEMON_LABEL, DAEMON_PLIST, launchDomain } from "./autostart";
import { launchctl, restore, snapshot, type Snapshot } from "./migrate";
import { HOME_DIR } from "./paths";
import { RELEASE_PUBKEY } from "./release-pubkey";

export const VERSION: string = pkg.version;
export const BUNDLE_ID = "com.dwindi.palka";

const env = process.env;
const PORT = Number(env.PALKA_PORT) || 7777;
const API = `http://127.0.0.1:${PORT}`;
export const RELEASE_BASE = (env.PALKA_RELEASE_BASE || "https://palka.dwindi.com").replace(/\/+$/, "");
const PUBKEY = env.PALKA_RELEASE_PUBKEY || RELEASE_PUBKEY;
const HEALTH_TIMEOUT = 15_000;
const MAX_ARCHIVE = 300 * 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;

const UPDATES_DIR = join(HOME_DIR, "updates");
const CHECK_FILE = join(HOME_DIR, "update.json");
const STATE_FILE = join(HOME_DIR, "update-state.json");
export const UPDATE_LOG = join(UPDATES_DIR, "update.log");

const COMPILED = platform.isCompiled(import.meta.dir);

/** Compares "1.2.3" style versions. Anything else is treated as 0.0.0. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => (/^\d+(\.\d+){0,2}$/.test(v) ? v.split(".").map(Number) : [0]);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/**
 * On macOS: Palka.app bundle path.
 * On Windows: install folder containing palka-daemon.exe.
 * Null for a source install (`bun src/...`).
 */
export function bundlePath(): string | null {
  if (!COMPILED) return null;
  try {
    const exe = realpathSync(process.execPath);
    if (platform.id === "win32") {
      return exe.toLowerCase().endsWith(".exe") ? dirname(exe) : null;
    }
    const bundle = dirname(dirname(dirname(exe)));
    return bundle.endsWith(".app") && basename(dirname(exe)) === "MacOS" ? bundle : null;
  } catch {
    return null;
  }
}

function plistValue(bundle: string, key: string): string | null {
  const out = Bun.spawnSync(["plutil", "-extract", key, "raw", "-o", "-", join(bundle, "Contents/Info.plist")], { stderr: "ignore" });
  return out.exitCode === 0 ? out.stdout.toString().trim() : null;
}

export interface Manifest {
  version: string;
  url: string;
  sha256: string;
  size?: number;
  minMacOS?: string;
  minWindows?: string;
  notes?: string;
  published?: string;
  announcement?: Announcement;
}

/** Picks the platform-specific asset record from a verified latest.json object. */
export function selectPlatformAsset(data: Record<string, any>, os: NodeJS.Platform = process.platform, arch: string = process.arch): Manifest {
  const copy: Record<string, any> = { ...data };
  if (os === "win32") {
    const win = copy.windows?.[arch === "arm64" ? "arm64" : "x64"] ?? copy.windows ?? copy.win32;
    if (typeof win?.url !== "string" || !/^[0-9a-f]{64}$/i.test(String(win.sha256))) {
      throw new Error(`Palka ${copy.version} has no Windows build yet.`);
    }
    copy.url = win.url;
    copy.sha256 = win.sha256;
    copy.size = win.size;
    copy.minWindows = win.minWindows;
  } else if (arch !== "arm64") {
    const x64 = copy.x64;
    if (typeof x64?.url !== "string" || !/^[0-9a-f]{64}$/i.test(String(x64.sha256))) {
      throw new Error(`Palka ${copy.version} has no Intel build yet.`);
    }
    copy.url = x64.url;
    copy.sha256 = x64.sha256;
    copy.size = x64.size;
    copy.minMacOS = x64.minMacOS;
  }
  delete copy.x64;
  delete copy.windows;
  delete copy.win32;
  return copy as Manifest;
}

export async function fetchManifest(): Promise<Manifest> {
  const get = async (name: string) => {
    const res = await fetch(`${RELEASE_BASE}/${name}?t=${Date.now()}`, {
      headers: { "Cache-Control": "no-cache", "User-Agent": `Palka/${VERSION}` },
      signal: AbortSignal.timeout(20_000),
    }).catch((err) => {
      throw new Error(`Could not reach ${RELEASE_BASE} (${err.message}).`);
    });
    if (!res.ok) throw new Error(`${RELEASE_BASE}/${name} answered ${res.status}.`);
    return new Uint8Array(await res.arrayBuffer());
  };
  const [body, sig] = await Promise.all([get("latest.json"), get("latest.json.sig")]);
  const key = createPublicKey({ key: Buffer.from(PUBKEY, "base64"), format: "der", type: "spki" });
  let valid = false;
  try {
    valid = verify(null, body, key, Buffer.from(new TextDecoder().decode(sig).trim(), "base64"));
  } catch {}
  if (!valid) throw new Error("The signature of latest.json is not valid. The update was refused.");
  const data = JSON.parse(new TextDecoder().decode(body));
  if (typeof data?.version !== "string" || typeof data.url !== "string" || !/^[0-9a-f]{64}$/i.test(String(data.sha256))) {
    throw new Error("latest.json is missing version, url or sha256.");
  }
  const announcement = parseAnnouncement(data.announcement);
  if (announcement) data.announcement = announcement;
  else delete data.announcement;
  return selectPlatformAsset(data);
}

export interface CheckState {
  enabled: boolean;
  lastCheck?: string;
  latest?: Manifest | null;
  error?: string | null;
  later?: { since: string; version: string } | null;
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return { ...fallback, ...JSON.parse(readFileSync(file, "utf8")) };
  } catch {
    return fallback;
  }
}

const readCheck = () => readJson<CheckState>(CHECK_FILE, { enabled: true });
function writeCheck(state: CheckState) {
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(CHECK_FILE, JSON.stringify(state, null, 2));
}

let checking: Promise<CheckState> | null = null;

export function checkNow(): Promise<CheckState> {
  checking ??= (async () => {
    let latest: Manifest | null = null;
    let error: string | null = null;
    try {
      latest = await fetchManifest();
    } catch (err: any) {
      error = err.message;
    }
    const state = readCheck();
    if (latest) {
      state.latest = latest;
      if (compareVersions(latest.version, VERSION) <= 0) state.later = null;
    }
    state.error = error;
    state.lastCheck = new Date().toISOString();
    writeCheck(state);
    return state;
  })().finally(() => {
    checking = null;
  });
  return checking;
}

export function setEnabled(enabled: boolean) {
  writeCheck({ ...readCheck(), enabled });
}

export function startChecks() {
  if (!bundlePath() && !env.PALKA_RELEASE_BASE) return;
  const tick = () => {
    const state = readCheck();
    const last = state.lastCheck ? Date.parse(state.lastCheck) : 0;
    if (state.enabled && Date.now() - last > DAY) checkNow().catch(() => {});
  };
  setTimeout(tick, 60_000);
  setInterval(tick, 60 * 60 * 1000);
}

export function installLater(activeApps: () => number): boolean {
  const check = readCheck();
  const latest = check.latest;
  if (!latest || compareVersions(latest.version, VERSION) <= 0) throw new Error("No newer version of Palka has been found.");
  if (!bundlePath()) throw new Error("This copy of Palka runs from source, so it cannot update itself.");
  if (busy()) throw new Error("An update is already running.");
  if (activeApps() === 0) {
    startInstall();
    return false;
  }
  writeCheck({ ...check, later: { since: new Date().toISOString(), version: latest.version } });
  return true;
}

export function cancelLater() {
  writeCheck({ ...readCheck(), later: null });
}

const LATER_TICK = 1500;
const LATER_GRACE = 30_000;

export function startLaterWatch(activeApps: () => number) {
  const bootedAt = Date.now();
  let idleTicks = 0;
  setInterval(() => {
    const { later, latest } = readCheck();
    if (later && (!latest || compareVersions(latest.version, VERSION) <= 0)) return cancelLater();
    if (!later || Date.now() - bootedAt < LATER_GRACE) return void (idleTicks = 0);
    idleTicks = activeApps() === 0 ? idleTicks + 1 : 0;
    if (idleTicks < 2 || busy()) return;
    idleTicks = 0;
    cancelLater();
    try {
      startInstall();
    } catch (err: any) {
      writeCheck({ ...readCheck(), error: err.message });
    }
  }, LATER_TICK);
}

export type Phase = "checking" | "downloading" | "verifying" | "installing" | "restarting" | "done" | "failed" | "rolledBack";

export interface InstallState {
  pid: number;
  from: string;
  to?: string;
  phase: Phase;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  restarted?: string[];
  failed?: string[];
  shares?: ShareResult[];
}

export interface ShareResult {
  name: string;
  before?: string;
  after?: string;
  status: "online" | "failed";
}

function normalizeShares(list: unknown): ShareResult[] | undefined {
  if (!Array.isArray(list)) return undefined;
  return list.map((s) => (typeof s === "string" ? { name: s, status: "failed" as const } : (s as ShareResult)));
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function installState(): InstallState | null {
  const state = readJson<InstallState | null>(STATE_FILE, null);
  if (state) state.shares = normalizeShares(state.shares);
  if (state && !["done", "failed", "rolledBack"].includes(state.phase) && !alive(state.pid)) {
    return { ...state, phase: "failed", error: state.error ?? "The update process stopped before it finished." };
  }
  return state;
}

const busy = () => {
  const s = installState();
  return !!s && !["done", "failed", "rolledBack"].includes(s.phase);
};

function activeAnnouncement(latest: Manifest | null): Announcement | null {
  const a = parseAnnouncement(latest?.announcement);
  return a && announcementActive(a) ? a : null;
}

export function status() {
  const check = readCheck();
  const bundle = bundlePath();
  const latest = check.latest ?? null;
  return {
    version: VERSION,
    supported: !!bundle,
    enabled: check.enabled,
    checking: checking !== null,
    lastCheck: check.lastCheck ?? null,
    error: check.error ?? null,
    latest,
    available: !!latest && compareVersions(latest.version, VERSION) > 0,
    later: latest && compareVersions(latest.version, VERSION) > 0 ? (check.later ?? null) : null,
    install: installState(),
    announcement: activeAnnouncement(latest),
  };
}

export function startInstall() {
  const bundle = bundlePath();
  if (!bundle) throw new Error("This copy of Palka runs from source, so it cannot update itself.");
  if (busy()) throw new Error("An update is already running.");
  mkdirSync(UPDATES_DIR, { recursive: true });
  const log = Bun.file(UPDATE_LOG);
  const proc = Bun.spawn([process.execPath, "self-update", "--yes"], {
    cwd: UPDATES_DIR,
    stdin: "ignore",
    stdout: log,
    stderr: log,
    detached: true,
    windowsHide: true,
    env: { ...env, PALKA_UPDATE_SPAWNED: "1" },
  });
  proc.unref();
}

type Log = (line: string) => void;

async function health(): Promise<string | null> {
  return fetch(`${API}/api/health`, { signal: AbortSignal.timeout(1500) })
    .then((r) => (r.ok ? (r.json() as Promise<{ version?: string }>) : null))
    .then((d) => d?.version ?? null)
    .catch(() => null);
}

async function waitForVersion(version: string | null, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  do {
    const v = await health();
    if (v && (version === null || v === version)) return true;
    await Bun.sleep(400);
  } while (Date.now() < until);
  return false;
}

async function restartDaemon(): Promise<boolean> {
  const target = `${launchDomain()}/${DAEMON_LABEL}`;
  if ((await launchctl("kickstart", "-k", target)).code === 0) return true;
  if (!existsSync(DAEMON_PLIST)) return false;
  return (await launchctl("bootstrap", launchDomain(), DAEMON_PLIST)).code === 0;
}

function shellPids(bundle: string): number[] {
  const exe = join(bundle, "Contents/MacOS/Palka");
  const out = Bun.spawnSync(["ps", "-axo", "pid=,comm="]).stdout.toString();
  return out
    .split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m && m[2] === exe)
    .map((m) => Number(m[1]));
}

async function relaunchShell(bundle: string, pids: number[], log: Log) {
  if (!pids.length) return;
  log("Reopening Palka…");
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  for (let i = 0; i < 25 && pids.some(alive); i++) await Bun.sleep(200);
  Bun.spawnSync(["open", bundle]);
}

async function reopenShares(shared: Snapshot["shared"], log: Log): Promise<ShareResult[]> {
  if (!shared.length) return [];
  log(`Reopening online previews: ${shared.map((a) => a.name).join(", ")}`);
  const failed = await restore({ running: [], shared });
  const until = Date.now() + 60_000;
  const results = new Map<string, ShareResult>();
  for (const app of shared) {
    if (failed.some((f) => f.startsWith(`${app.name} `))) results.set(app.id, { name: app.name, before: app.url, status: "failed" });
  }
  while (results.size < shared.length && Date.now() < until) {
    const apps: any[] = await fetch(`${API}/api/apps`)
      .then((r) => (r.ok ? r.json() : []))
      .catch(() => []);
    for (const app of shared) {
      if (results.has(app.id)) continue;
      const share = apps.find((a) => a.id === app.id)?.share;
      if (share?.status === "online" && share.url) results.set(app.id, { name: app.name, before: app.url, after: share.url, status: "online" });
      else if (!share || share.status === "error") results.set(app.id, { name: app.name, before: app.url, status: "failed" });
    }
    if (results.size < shared.length) await Bun.sleep(700);
  }
  const out = shared.map((app) => results.get(app.id) ?? { name: app.name, before: app.url, status: "failed" as const });
  for (const r of out) {
    if (r.status === "failed") log(`  ${r.name}: the online preview did not come back.`);
    else if (r.before && r.before !== r.after) log(`  ${r.name}: new address ${r.after} (was ${r.before})`);
    else log(`  ${r.name}: online at ${r.after}`);
  }
  return out;
}

async function run(cmd: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out: (out + err).trim() };
}

export interface UpdateResult {
  updated: boolean;
  from: string;
  to?: string;
  upToDate?: boolean;
  rolledBack?: boolean;
  error?: string;
  restarted: string[];
  failed: string[];
  shares: ShareResult[];
}

export async function available(): Promise<{ current: string; latest: Manifest; newer: boolean }> {
  const latest = await fetchManifest();
  return { current: VERSION, latest, newer: compareVersions(latest.version, VERSION) > 0 };
}

function buildWindowsUpdateHelper(opts: {
  installDir: string;
  freshDir: string;
  oldDir: string;
  stagingDir: string;
  stateFile: string;
  port: number;
  from: string;
  to: string;
  runningIds: string[];
  sharedIds: string[];
}): string {
  const psEscape = (s: string) => s.replace(/'/g, "''");
  const arr = (items: string[]) => (items.length ? `@(${items.map((x) => `'${psEscape(x)}'`).join(", ")})` : "@()");
  return `$ErrorActionPreference = 'Stop'
$InstallDir = '${psEscape(opts.installDir)}'
$FreshDir   = '${psEscape(opts.freshDir)}'
$OldDir     = '${psEscape(opts.oldDir)}'
$Staging    = '${psEscape(opts.stagingDir)}'
$StateFile  = '${psEscape(opts.stateFile)}'
$Port       = ${opts.port}
$FromVer    = '${psEscape(opts.from)}'
$ToVer      = '${psEscape(opts.to)}'
$RunIds     = ${arr(opts.runningIds)}
$ShareIds   = ${arr(opts.sharedIds)}

function Save-State($phase, $err) {
  $obj = @{ pid = $PID; from = $FromVer; to = $ToVer; phase = $phase; startedAt = (Get-Date -Format o); finishedAt = (Get-Date -Format o) }
  if ($err) { $obj.error = $err }
  $obj | ConvertTo-Json -Depth 4 | Set-Content -Path $StateFile -Encoding UTF8
}

function Stop-PalkaProcesses {
  Get-Process -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -and $_.Path.StartsWith($InstallDir, [System.StringComparison]::OrdinalIgnoreCase) } catch { $false }
  } | Stop-Process -Force -ErrorAction SilentlyContinue
}

function Start-Palka {
  $tray = Join-Path $InstallDir 'Palka.exe'
  $daemon = Join-Path $InstallDir 'palka-daemon.exe'
  if (Test-Path $tray) {
    Start-Process -FilePath $tray -ArgumentList '--tray' | Out-Null
  } else {
    Start-Process -FilePath $daemon -ArgumentList 'daemon','run' -WindowStyle Hidden | Out-Null
  }
}

function Wait-Healthy($expectedVersion, $seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2
      if ($r.ok -and (-not $expectedVersion -or $r.version -eq $expectedVersion)) { return $true }
    } catch {}
    Start-Sleep -Milliseconds 400
  }
  return $false
}

try {
  Start-Sleep -Milliseconds 600
  Stop-PalkaProcesses
  Start-Sleep -Milliseconds 800
  if (Test-Path $OldDir) { Remove-Item -Recurse -Force $OldDir }
  Move-Item -Path $InstallDir -Destination $OldDir -Force
  try {
    Move-Item -Path $FreshDir -Destination $InstallDir -Force
  } catch {
    if (Test-Path $OldDir) { Move-Item -Path $OldDir -Destination $InstallDir -Force }
    throw
  }
  Start-Palka
  if (-not (Wait-Healthy $ToVer 15)) {
    Stop-PalkaProcesses
    Start-Sleep -Milliseconds 600
    if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir }
    Move-Item -Path $OldDir -Destination $InstallDir -Force
    Start-Palka
    [void](Wait-Healthy $null 20)
    Save-State 'rolledBack' "Palka $ToVer did not start, so $FromVer was put back."
    exit 1
  }
  foreach ($id in $RunIds) {
    try { Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/apps/$id/start" -ContentType 'application/json' -Body '{}' | Out-Null } catch {}
  }
  foreach ($id in $ShareIds) {
    for ($i = 0; $i -lt 30; $i++) {
      try {
        Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/apps/$id/share" -ContentType 'application/json' -Body '{}' | Out-Null
        break
      } catch { Start-Sleep -Milliseconds 500 }
    }
  }
  if (Test-Path $OldDir) { Remove-Item -Recurse -Force $OldDir -ErrorAction SilentlyContinue }
  if (Test-Path $Staging) { Remove-Item -Recurse -Force $Staging -ErrorAction SilentlyContinue }
  Save-State 'done' $null
} catch {
  Save-State 'failed' $_.Exception.Message
  exit 1
}
`;
}

async function selfUpdateWindows(bundle: string, log: Log, confirm: (m: Manifest) => boolean | Promise<boolean>): Promise<UpdateResult> {
  const from = VERSION;
  const base: UpdateResult = { updated: false, from, restarted: [], failed: [], shares: [] };
  const state: InstallState = { pid: process.pid, from, phase: "checking", startedAt: new Date().toISOString() };
  const save = (patch: Partial<InstallState>) => {
    Object.assign(state, patch);
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  };
  const finish = (patch: Partial<InstallState>) => save({ ...patch, finishedAt: new Date().toISOString() });
  save({});

  const staging = join(UPDATES_DIR, `staging-${process.pid}`);
  try {
    log(`Checking ${RELEASE_BASE} for a new version…`);
    const manifest = await fetchManifest();
    writeCheck({ ...readCheck(), latest: manifest, lastCheck: new Date().toISOString(), error: null });
    if (compareVersions(manifest.version, from) <= 0) {
      log(`Palka ${from} is up to date (published: ${manifest.version}).`);
      finish({ phase: "done", to: manifest.version });
      return { ...base, upToDate: true, to: manifest.version };
    }
    save({ to: manifest.version });
    if (!(await confirm(manifest))) {
      rmSync(STATE_FILE, { force: true });
      return { ...base, to: manifest.version, error: "Cancelled." };
    }

    save({ phase: "downloading" });
    const url = new URL(manifest.url, `${RELEASE_BASE}/`).toString();
    log(`Downloading ${url}…`);
    const res = await fetch(url, { headers: { "User-Agent": `Palka/${VERSION}` }, signal: AbortSignal.timeout(10 * 60_000) }).catch((err) => {
      throw new Error(`Download failed (${err.message}).`);
    });
    if (!res.ok) throw new Error(`Download failed: ${url} answered ${res.status}.`);
    if (Number(res.headers.get("content-length") ?? 0) > MAX_ARCHIVE) throw new Error("The download is larger than expected.");
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.byteLength > MAX_ARCHIVE) throw new Error("The download is larger than expected.");

    save({ phase: "verifying" });
    const sha = createHash("sha256").update(data).digest("hex");
    if (sha !== manifest.sha256.toLowerCase()) throw new Error("The download does not match the sha256 in latest.json.");

    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const zipPath = join(staging, "Palka-windows.zip");
    const unpacked = join(staging, "unpacked");
    writeFileSync(zipPath, data);
    const expand = await run([
      "powershell.exe",
      "-NoProfile",
      "-Command",
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${unpacked.replace(/'/g, "''")}' -Force`,
    ]);
    if (expand.code !== 0) throw new Error(`The archive cannot be unpacked: ${expand.out}`);
    const freshDir = existsSync(join(unpacked, "Palka", "palka-daemon.exe")) ? join(unpacked, "Palka") : unpacked;
    const newDaemon = join(freshDir, "palka-daemon.exe");
    if (!existsSync(newDaemon)) throw new Error("The archive does not contain palka-daemon.exe.");

    // If the currently installed binary is Authenticode-signed, require the update to have a Valid signature too.
    const currentSig = await run([
      "powershell.exe",
      "-NoProfile",
      "-Command",
      `(Get-AuthenticodeSignature -LiteralPath '${process.execPath.replace(/'/g, "''")}').Status`,
    ]);
    if (currentSig.out.trim() === "Valid") {
      const nextSig = await run([
        "powershell.exe",
        "-NoProfile",
        "-Command",
        `(Get-AuthenticodeSignature -LiteralPath '${newDaemon.replace(/'/g, "''")}').Status`,
      ]);
      if (nextSig.out.trim() !== "Valid") {
        throw new Error(`The new Windows binary signature check failed (${nextSig.out}).`);
      }
    }

    save({ phase: "installing" });
    cancelLater();
    const daemonWasUp = (await health()) !== null;
    const snap: Snapshot = daemonWasUp ? await snapshot() : { running: [], shared: [] };
    const helper = join(UPDATES_DIR, `apply-${process.pid}.ps1`);
    writeFileSync(
      helper,
      buildWindowsUpdateHelper({
        installDir: bundle,
        freshDir,
        oldDir: `${bundle}.old`,
        stagingDir: staging,
        stateFile: STATE_FILE,
        port: PORT,
        from,
        to: manifest.version,
        runningIds: snap.running.map((a) => a.id),
        sharedIds: snap.shared.map((a) => a.id),
      }),
      "utf8",
    );
    log(`Launching Windows update helper for ${manifest.version}…`);
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", helper], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return { ...base, updated: true, to: manifest.version };
  } catch (err: any) {
    rmSync(staging, { recursive: true, force: true });
    finish({ phase: "failed", error: err.message });
    throw err;
  }
}

export async function selfUpdate(log: Log, confirm: (m: Manifest) => boolean | Promise<boolean> = () => true): Promise<UpdateResult> {
  const bundle = bundlePath();
  if (!bundle) throw new Error("This is a source install (or a standalone binary). Update it with git pull instead.");
  if (platform.id === "win32") return selfUpdateWindows(bundle, log, confirm);

  const from = plistValue(bundle, "CFBundleShortVersionString") ?? VERSION;
  const base: UpdateResult = { updated: false, from, restarted: [], failed: [], shares: [] };
  if (busy() && installState()?.pid !== process.pid) throw new Error("An update is already running.");

  const state: InstallState = { pid: process.pid, from, phase: "checking", startedAt: new Date().toISOString() };
  const save = (patch: Partial<InstallState>) => {
    Object.assign(state, patch);
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  };
  const finish = (patch: Partial<InstallState>) => save({ ...patch, finishedAt: new Date().toISOString() });
  save({});

  const parent = dirname(bundle);
  const staging = join(parent, `.palka-update-${process.pid}`);
  const old = `${bundle}.old`;
  try {
    log(`Checking ${RELEASE_BASE} for a new version…`);
    const manifest = await fetchManifest();
    writeCheck({ ...readCheck(), latest: manifest, lastCheck: new Date().toISOString(), error: null });
    if (compareVersions(manifest.version, from) <= 0) {
      log(`Palka ${from} is up to date (published: ${manifest.version}).`);
      finish({ phase: "done", to: manifest.version });
      return { ...base, upToDate: true, to: manifest.version };
    }
    if (manifest.minMacOS && compareVersions(platform.osVersion(), manifest.minMacOS) < 0) {
      throw new Error(`Palka ${manifest.version} needs macOS ${manifest.minMacOS} or later (this Mac has ${platform.osVersion()}).`);
    }
    save({ to: manifest.version });
    if (!(await confirm(manifest))) {
      rmSync(STATE_FILE, { force: true });
      return { ...base, to: manifest.version, error: "Cancelled." };
    }

    save({ phase: "downloading" });
    const url = new URL(manifest.url, `${RELEASE_BASE}/`).toString();
    log(`Downloading ${url}…`);
    const res = await fetch(url, { headers: { "User-Agent": `Palka/${VERSION}` }, signal: AbortSignal.timeout(10 * 60_000) }).catch((err) => {
      throw new Error(`Download failed (${err.message}).`);
    });
    if (!res.ok) throw new Error(`Download failed: ${url} answered ${res.status}.`);
    if (Number(res.headers.get("content-length") ?? 0) > MAX_ARCHIVE) throw new Error("The download is larger than expected.");
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.byteLength > MAX_ARCHIVE) throw new Error("The download is larger than expected.");

    save({ phase: "verifying" });
    const sha = createHash("sha256").update(data).digest("hex");
    if (sha !== manifest.sha256.toLowerCase()) throw new Error("The download does not match the sha256 in latest.json.");
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const archive = join(staging, "Palka.tar.gz");
    writeFileSync(archive, data);
    const listing = await run(["tar", "-tzf", archive]);
    if (listing.code !== 0) throw new Error(`The archive cannot be read: ${listing.out}`);
    if (listing.out.split("\n").some((p) => !/^(\.\/)?Palka\.app(\/|$)/.test(p) || p.split("/").includes(".."))) {
      throw new Error("The archive holds something other than Palka.app.");
    }
    const untar = await run(["tar", "-xzf", archive, "-C", staging]);
    if (untar.code !== 0) throw new Error(`The archive cannot be unpacked: ${untar.out}`);
    const fresh = join(staging, "Palka.app");
    if (plistValue(fresh, "CFBundleIdentifier") !== BUNDLE_ID) throw new Error(`The new bundle is not ${BUNDLE_ID}.`);
    const freshVersion = plistValue(fresh, "CFBundleShortVersionString");
    if (freshVersion !== manifest.version) throw new Error(`The new bundle is version ${freshVersion}, not ${manifest.version}.`);
    const sig = await run(["codesign", "--verify", "--strict", "--deep", fresh]);
    if (sig.code !== 0) throw new Error(`The new bundle's code signature is broken: ${sig.out}`);

    save({ phase: "installing" });
    cancelLater();
    const daemonWasUp = (await health()) !== null;
    const snap: Snapshot = daemonWasUp ? await snapshot() : { running: [], shared: [] };
    if (snap.running.length) log(`Running apps: ${snap.running.map((a) => a.name).join(", ")}`);
    const shells = shellPids(bundle);
    log(`Installing Palka ${manifest.version} in ${bundle}…`);
    rmSync(old, { recursive: true, force: true });
    renameSync(bundle, old);
    try {
      renameSync(fresh, bundle);
    } catch (err) {
      renameSync(old, bundle);
      throw err;
    }

    save({ phase: "restarting" });
    const reload = async () => {
      const failed = await restore({ running: snap.running, shared: [] });
      const shares = await reopenShares(snap.shared, log);
      return { failed, shares, restarted: snap.running.map((a) => a.name).filter((n) => !failed.includes(n)) };
    };
    let healthy = true;
    if (daemonWasUp || existsSync(DAEMON_PLIST)) {
      log("Restarting the daemon…");
      healthy = (await restartDaemon()) && (await waitForVersion(manifest.version, HEALTH_TIMEOUT));
    }

    if (!healthy) {
      log(`The new daemon did not report version ${manifest.version} within ${HEALTH_TIMEOUT / 1000} seconds. Putting Palka ${from} back…`);
      rmSync(bundle, { recursive: true, force: true });
      renameSync(old, bundle);
      await restartDaemon();
      const up = await waitForVersion(null, 30_000);
      const none = (a: Snapshot["shared"][number]): ShareResult => ({ name: a.name, before: a.url, status: "failed" });
      const { failed, restarted, shares } = up
        ? await reload()
        : { failed: snap.running.map((a) => a.name), restarted: [], shares: snap.shared.map(none) };
      await relaunchShell(bundle, shells, log);
      const error = `Palka ${manifest.version} did not start, so ${from} was put back.`;
      finish({ phase: "rolledBack", error, restarted, failed, shares });
      return { ...base, to: manifest.version, rolledBack: true, error, restarted, failed, shares };
    }

    if (snap.running.length) log("Starting the apps again…");
    const { failed, restarted, shares } = await reload();
    await relaunchShell(bundle, shells, log);
    rmSync(old, { recursive: true, force: true });
    finish({ phase: "done", restarted, failed, shares });
    log(`Palka ${manifest.version} is installed.`);
    return { ...base, updated: true, to: manifest.version, restarted, failed, shares };
  } catch (err: any) {
    if (!existsSync(bundle) && existsSync(old)) renameSync(old, bundle);
    finish({ phase: "failed", error: err.message });
    throw err;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
