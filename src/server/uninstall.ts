/**
 * `palka uninstall`: removes Palka from macOS or Windows.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { platform } from "../platform";
import {
  APP_HOME,
  APP_LABEL,
  HOME_DIR,
  LEGACY_HOME,
  LEGACY_LABEL,
  LEGACY_MENU_LABEL,
  LEGACY_SECRET_SERVICE,
  SECRET_SERVICE,
  launchAgentPlist,
} from "./paths";

const env = process.env;
const BUNDLE_ID = "com.dwindi.palka";
const list = (v: string | undefined) => (v ? v.split(platform.delimiter).filter(Boolean) : undefined);
const LIBRARY = env.PALKA_UNINSTALL_LIBRARY ?? join(homedir(), "Library");
const TRASH = env.PALKA_UNINSTALL_TRASH ?? join(homedir(), ".Trash");
const domain = () => `gui/${process.getuid!()}`;

export interface Plan {
  bundles: string[];
  links: string[];
  jobs: string[];
  data: string[];
  library: string[];
  keychain: string[];
  tunnel?: { id: string; routed: string[] };
}

function sh(cmd: string[]): { code: number; out: string } {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", windowsHide: true });
  return { code: p.exitCode ?? 1, out: p.stdout.toString() };
}

const exists = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

function isPalkaBundle(path: string): boolean {
  if (platform.id === "win32") {
    return existsSync(join(path, "palka-daemon.exe")) || existsSync(join(path, "Palka.exe"));
  }
  const plist = join(path, "Contents/Info.plist");
  if (!existsSync(plist)) return false;
  return sh(["plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", plist]).out.trim() === BUNDLE_ID;
}

function bundleOf(path: string): string | null {
  if (platform.id === "win32") {
    return path.toLowerCase().endsWith(".exe") ? dirname(path) : null;
  }
  const at = path.indexOf(".app/Contents/");
  return at === -1 ? null : path.slice(0, at + 4);
}

function jobLoaded(label: string): boolean {
  if (platform.id === "win32") return false;
  return sh(["launchctl", "print", `${domain()}/${label}`]).code === 0;
}

function planWindows(): Plan {
  const installDir = platform.installDir();
  const candidates = list(env.PALKA_UNINSTALL_APPS) ?? [installDir, bundleOf(process.execPath)];
  const bundles = [...new Set(candidates.filter((p): p is string => !!p))].filter(isPalkaBundle);

  const linkDirs = list(env.PALKA_UNINSTALL_LINK_DIRS) ?? [installDir, join(homedir(), ".local", "bin")];
  const links: string[] = [];
  for (const dir of linkDirs) {
    const cmdShim = join(dir, "palka.cmd");
    if (existsSync(cmdShim)) links.push(cmdShim);
  }
  const startMenu = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs", "Palka.lnk");
  if (existsSync(startMenu)) links.push(startMenu);

  const jobs = platform.autostart.isInstalled(APP_LABEL) ? ["HKCU\\...\\Run\\Palka"] : [];
  const data = [...new Set([HOME_DIR, APP_HOME, LEGACY_HOME])].filter(exists);
  const localApp = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  const webViewCache = join(localApp, "Palka", "EBWebView");
  const library = exists(webViewCache) ? [webViewCache] : [];

  let tunnel: Plan["tunnel"];
  try {
    const settings = JSON.parse(readFileSync(join(HOME_DIR, "settings.json"), "utf8"));
    if (settings.tunnelId) tunnel = { id: settings.tunnelId, routed: settings.routed ?? [] };
  } catch {}

  return {
    bundles,
    links,
    jobs,
    data,
    library,
    keychain: [SECRET_SERVICE, LEGACY_SECRET_SERVICE].filter((s): s is string => !!s),
    tunnel,
  };
}

export function plan(): Plan {
  if (platform.id === "win32") return planWindows();

  const linkDirs = list(env.PALKA_UNINSTALL_LINK_DIRS) ?? ["/usr/local/bin", join(homedir(), ".local/bin")];
  const links: { path: string; target: string }[] = [];
  for (const dir of linkDirs) {
    const path = join(dir, "palka");
    try {
      if (lstatSync(path).isSymbolicLink()) links.push({ path, target: resolve(dir, readlinkSync(path)) });
    } catch {}
  }

  const candidates = list(env.PALKA_UNINSTALL_APPS) ?? [
    "/Applications/Palka.app",
    join(homedir(), "Applications/Palka.app"),
    bundleOf(process.execPath),
    ...links.map((l) => bundleOf(l.target)),
  ];
  const bundles = [...new Set(candidates.filter((p): p is string => !!p))].filter(isPalkaBundle);

  const ours = (target: string) => {
    const bundle = bundleOf(target);
    if (!bundle || !target.endsWith("/Contents/MacOS/palka-daemon")) return false;
    return bundles.includes(bundle) || (!existsSync(bundle) && basename(bundle) === "Palka.app");
  };

  const jobs = [...new Set([APP_LABEL, LEGACY_LABEL, LEGACY_MENU_LABEL])].filter(
    (label) => existsSync(launchAgentPlist(label)) || jobLoaded(label),
  );

  const data = [...new Set([HOME_DIR, APP_HOME, LEGACY_HOME])].filter(exists);

  const library = [
    `Caches/${BUNDLE_ID}`,
    `WebKit/${BUNDLE_ID}`,
    `HTTPStorages/${BUNDLE_ID}`,
    `HTTPStorages/${BUNDLE_ID}.binarycookies`,
    `Preferences/${BUNDLE_ID}.plist`,
    `Saved Application State/${BUNDLE_ID}.savedState`,
    "Caches/palka-menubar",
    "WebKit/palka-menubar",
    "HTTPStorages/palka-menubar",
  ]
    .map((p) => join(LIBRARY, p))
    .filter(exists);

  let tunnel: Plan["tunnel"];
  try {
    const settings = JSON.parse(readFileSync(join(HOME_DIR, "settings.json"), "utf8"));
    if (settings.tunnelId) tunnel = { id: settings.tunnelId, routed: settings.routed ?? [] };
  } catch {}

  return {
    bundles,
    links: links.filter((l) => ours(l.target)).map((l) => l.path),
    jobs,
    data,
    library,
    keychain: [SECRET_SERVICE, LEGACY_SECRET_SERVICE].filter((s): s is string => !!s),
    tunnel,
  };
}

function trash(path: string): "trash" | "deleted" {
  if (platform.id === "win32") {
    rmSync(path, { recursive: true, force: true });
    return "deleted";
  }
  const name = basename(path);
  let dest = join(TRASH, name);
  for (let i = 2; exists(dest); i++) dest = join(TRASH, name.replace(/(\.[^.]+)?$/, ` ${i}$1`));
  try {
    renameSync(path, dest);
    return "trash";
  } catch {
    rmSync(path, { recursive: true, force: true });
    return "deleted";
  }
}

const pause = (ms: number) => Bun.sleepSync(ms);
const signal = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(pid, sig);
  } catch {}
};

function bundleProcesses(bundles: string[], executable?: string): number[] {
  const pids = new Set<number>();
  for (const bundle of bundles) {
    const pattern = `^${bundle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/Contents/MacOS/${executable ?? ""}`;
    for (const line of sh(["pgrep", "-f", pattern]).out.split("\n")) {
      const pid = Number(line);
      if (pid && pid !== process.pid) pids.add(pid);
    }
  }
  return [...pids];
}

function waitGone(pids: number[], ms: number): number[] {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let t = 0; t < ms && pids.some(alive); t += 100) pause(100);
  return pids.filter(alive);
}

export interface Step {
  ok: boolean;
  text: string;
}

function runWindows(p: Plan, purge: boolean, report: (s: Step) => void): void {
  // 1. Stop Palka.exe & palka-daemon.exe
  sh(["taskkill", "/IM", "Palka.exe", "/F"]);
  sh(["taskkill", "/IM", "palka-daemon.exe", "/F"]);
  report({ ok: true, text: "Stopped Palka processes" });

  // 2. Remove autostart Run key
  if (p.jobs.length) {
    sh(["reg", "delete", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "Palka", "/f"]);
    report({ ok: !platform.autostart.isInstalled(APP_LABEL), text: "Removed Windows startup entry" });
  }

  // 3. Remove shims / shortcuts & install folder
  for (const link of p.links) {
    rmSync(link, { force: true });
    report({ ok: !exists(link), text: `Removed ${link}` });
  }
  for (const bundle of p.bundles) {
    rmSync(bundle, { recursive: true, force: true });
    report({ ok: !exists(bundle), text: `Deleted ${bundle}` });
  }

  if (!purge) return;

  for (const path of p.data) {
    rmSync(path, { recursive: true, force: true });
    report({ ok: !exists(path), text: `Removed ${path}` });
  }
  for (const path of p.library) {
    rmSync(path, { recursive: true, force: true });
  }
  if (p.library.length) report({ ok: p.library.every((x) => !exists(x)), text: "Removed WebView2 cache for Palka" });

  const removed = p.keychain.reduce((n, s) => n + platform.secrets.purgeService(s), 0);
  report({
    ok: true,
    text: removed ? `Removed ${removed} saved password${removed === 1 ? "" : "s"}` : "No saved fallback passwords",
  });
}

export function run(p: Plan, purge: boolean, report: (s: Step) => void): void {
  if (platform.id === "win32") return runWindows(p, purge, report);

  const shells = bundleProcesses(p.bundles, "Palka( |$)");
  for (const pid of shells) signal(pid, "SIGTERM");
  if (shells.length) {
    const left = waitGone(shells, 5000);
    for (const pid of left) signal(pid, "SIGKILL");
    report({ ok: true, text: "Quit Palka" });
  }

  for (const label of p.jobs) {
    sh(["launchctl", "bootout", `${domain()}/${label}`]);
    rmSync(launchAgentPlist(label), { force: true });
    report({ ok: !jobLoaded(label), text: `Removed the background service ${label}` });
  }
  const stray = bundleProcesses(p.bundles);
  for (const pid of stray) signal(pid, "SIGTERM");
  for (const pid of waitGone(stray, 5000)) signal(pid, "SIGKILL");

  for (const link of p.links) {
    rmSync(link, { force: true });
    report({ ok: !exists(link), text: `Removed the palka command (${link})` });
  }
  for (const bundle of p.bundles) {
    const how = trash(bundle);
    report({ ok: !exists(bundle), text: how === "trash" ? `Moved ${bundle} to the Trash` : `Deleted ${bundle}` });
  }

  if (!purge) return;

  for (const path of p.data) {
    if (lstatSync(path).isSymbolicLink()) rmSync(path, { force: true });
    else trash(path);
    report({ ok: !exists(path), text: `Removed ${path}` });
  }
  for (const path of p.library) {
    rmSync(path, { recursive: true, force: true });
  }
  if (p.library.length) report({ ok: p.library.every((x) => !exists(x)), text: "Removed macOS caches and preferences for Palka" });
  const removed = p.keychain.reduce((n, s) => n + platform.secrets.purgeService(s), 0);
  report({ ok: true, text: removed ? `Removed ${removed} saved password${removed === 1 ? "" : "s"} from the Keychain` : "No saved passwords in the Keychain" });
}

export const keptData = (p: Plan) => p.data.filter((d) => !lstatSync(d).isSymbolicLink());
