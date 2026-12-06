#!/usr/bin/env bun
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import qrcode from "qrcode-generator";
import { platform } from "./platform";
import { formatMsg, type Msg } from "./shared/i18n";
import "./shared/messages";
import {
  DAEMON_LABEL,
  DAEMON_LOG,
  DAEMON_PLIST,
  autostartStatus,
  installDaemonAutostart,
  isAutostartInstalled,
  uninstallDaemonAutostart,
} from "./server/autostart";
import * as migration from "./server/migrate";
import * as uninstaller from "./server/uninstall";
import * as updater from "./server/updater";
import { HOME_DIR, LEGACY_MENU_LABEL, launchAgentPlist } from "./server/paths";

const PORT = Number(process.env.PALKA_PORT) || 7777;
const BASE = `http://localhost:${PORT}`;
const LABEL = DAEMON_LABEL;
const MENU_LABEL = LEGACY_MENU_LABEL;
const MENU_PLIST = launchAgentPlist(MENU_LABEL);
const PLIST = DAEMON_PLIST;
const DATA_DIR = HOME_DIR;

interface App {
  id: string;
  name: string;
  path: string;
  port: number;
  group?: string;
  status: string;
  share?: { mode: string; status: string; url?: string; link?: string; error?: Msg } | null;
  access?: { protected: boolean; expiresAt: number | null };
  localUrl?: string | null;
  usage?: { cpu: number; mem: number } | null;
}

const HELP = `palka — run, manage and share your local web projects

  palka list                          list apps and their status
  palka add [folder] [options]        register a folder (default: the current folder)
          --name <name> --port <port> --group <group>
  palka scan <folder> [--import] [--group <group>]
                                      find projects; --import registers them all
  palka start|stop|restart <app...>   start / stop apps (name or part of a name)
  palka start|stop --all              every app
  palka start|stop --group <group>    every app in one group
  palka logs <app>                    follow the logs (Ctrl+C to quit)
  palka open <app>                    open the app in the browser
  palka share <app> [--qr]            online preview through Cloudflare Tunnel (--qr: show a QR code)
  palka unshare <app>                 stop the online preview
  palka deploy <app> [--target <name>] [--yes] [--json]
                                      build and preview a deploy; --yes uploads it
          --no-build                  use the output folder as it is
          --overwrite                 first deploy into a folder that already has files
          --confirm <folder>          first deploy into a WordPress/app folder: its name
          --allow-public              ship public variables whose names look like secrets
  palka deploy <app> --history [--target <name>]
                                      list the deploys of a target and which can be put back
  palka deploy <app> --rollback <id|previous> [--target <name>] [--yes]
                                      put an earlier release back, without a build
  palka rm <app>                      remove from the list (the folder is not touched)
  palka ui                            open the dashboard
  palka daemon install|uninstall|status
                                      start the daemon at login (launchd)
  palka menubar install|uninstall     macOS menu bar icon (source installs; Palka.app has its own)
  palka uninstall [--yes] [--purge | --keep-data]
                                      remove Palka from this Mac (asks before deleting your data)
  palka migrate [--check] [--yes] [--json]
                                      move a source install to the names Palka.app uses
  palka self-update [--check] [--yes] install the latest Palka.app (--check: only look)
  palka version                       print the version
`;

/** Set by commands with --json: errors are printed as JSON on stdout as well. */
let jsonErrors = false;

function fail(message: string): never {
  if (jsonErrors) console.log(JSON.stringify({ ok: false, error: message }));
  console.error(`palka: ${message}`);
  process.exit(1);
}

async function api<T>(path: string, method = "GET", data?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: method === "GET" ? undefined : { "Content-Type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(data ?? {}),
    });
  } catch {
    fail(`the daemon is not responding at ${BASE}. Run "palka daemon install" or "bun start".`);
  }
  const payload: any = await res.json().catch(() => ({}));
  if (!res.ok) fail(payload.code ? formatMsg({ code: payload.code, params: payload.params }, "en") : (payload.error ?? `request failed (${res.status})`));
  return payload as T;
}

/**
 * Splits argv into positionals and --flags. Booleans stand alone, `values` take the next
 * word. Anything else is an error: an ignored flag ("--rollback") would quietly do the
 * wrong thing.
 */
function parse(argv: string[], booleans: string[] = [], values: string[] = []) {
  const args: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (!word.startsWith("--")) {
      args.push(word);
      continue;
    }
    const key = word.slice(2);
    if (booleans.includes(key)) flags[key] = true;
    else if (values.includes(key)) flags[key] = argv[++i] ?? fail(`--${key} needs a value`);
    else fail(`unknown option --${key}. See "palka help".`);
  }
  return { args, flags };
}

function findApp(apps: App[], query: string): App {
  const q = query.toLowerCase();
  const exact = apps.find((a) => a.id === q || a.name.toLowerCase() === q);
  if (exact) return exact;
  const partial = apps.filter((a) => a.id.includes(q) || a.name.toLowerCase().includes(q));
  if (partial.length === 1) return partial[0]!;
  if (partial.length === 0) fail(`no app matches "${query}"`);
  fail(`"${query}" matches several apps: ${partial.map((a) => a.id).join(", ")}`);
}

function table(apps: App[]) {
  if (apps.length === 0) return console.log("No apps registered yet.");
  const rows = apps.map((a) => [
    a.status,
    a.id,
    String(a.port),
    a.usage ? `${a.usage.cpu}%` : "-",
    a.usage ? `${a.usage.mem} MB` : "-",
    a.group ?? "-",
    a.path,
  ]);
  const head = ["STATUS", "APP", "PORT", "CPU", "RAM", "GROUP", "FOLDER"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  for (const row of [head, ...rows]) {
    console.log(row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd());
  }
}

async function lifecycle(action: "start" | "stop" | "restart", argv: string[]) {
  const { args, flags } = parse(argv, ["all"], ["group"]);
  if (flags.all || flags.group != null) {
    if (action === "restart") fail("restart only works on apps named explicitly");
    const res = await api<{ results: { name: string; error?: Msg }[] }>("/api/bulk", "POST", {
      action,
      group: flags.all ? undefined : flags.group,
    });
    if (res.results.length === 0) fail("no matching apps");
    for (const r of res.results) console.log(r.error ? `✗ ${r.name}: ${formatMsg(r.error, "en")}` : `✓ ${r.name}`);
    if (res.results.some((r) => r.error)) process.exit(1);
    return;
  }
  if (args.length === 0) fail(`name an app, or use --all / --group <group>`);
  const apps = await api<App[]>("/api/apps");
  for (const query of args) {
    const app = findApp(apps, query);
    const next = await api<App>(`/api/apps/${app.id}/${action}`, "POST");
    console.log(`✓ ${app.name} → ${next.status}${action === "stop" ? "" : `  http://localhost:${app.port}`}`);
  }
}

async function logs(query?: string) {
  if (!query) fail("name an app");
  const app = findApp(await api<App[]>("/api/apps"), query);
  const res = await fetch(`${BASE}/api/apps/${app.id}/logs`);
  if (!res.ok || !res.body) fail("could not read the logs");
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of res.body) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop() ?? "";
    for (const part of parts) {
      if (part.startsWith("data: ")) console.log(JSON.parse(part.slice(6)).text);
    }
  }
}

async function sh(cmd: string[]): Promise<number> {
  return Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }).exited;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * (Re)loads a LaunchAgent. `launchctl bootout` returns before the old instance
 * is fully gone, so an immediate bootstrap can fail; retry for a few seconds.
 */
async function loadAgent(domain: string, label: string, plist: string): Promise<boolean> {
  await sh(["launchctl", "bootout", `${domain}/${label}`]);
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt > 0) await Bun.sleep(500);
    if ((await sh(["launchctl", "bootstrap", domain, plist])) === 0) return true;
  }
  return false;
}

/** Black-on-white QR drawn with half-block characters, two module rows per line. */
function printQr(text: string) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 2;
  const dark = (r: number, c: number) => r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
  for (let r = -quiet; r < n + quiet; r += 2) {
    let line = "";
    for (let c = -quiet; c < n + quiet; c++) {
      const top = dark(r, c);
      const bottom = dark(r + 1, c);
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    console.log(`\x1b[47;30m${line}\x1b[0m`);
  }
}

async function menubar(sub?: string) {
  if (platform.id === "win32") {
    console.log("On Windows, Palka.exe provides the system tray icon directly (no separate menubar helper needed).");
    return;
  }
  const domain = `gui/${process.getuid!()}`;
  const binary = join(DATA_DIR, "palka-menubar");
  switch (sub) {
    case "install": {
      if (!Bun.which("swiftc")) fail("needs the Xcode Command Line Tools. Run: xcode-select --install");
      mkdirSync(DATA_DIR, { recursive: true });
      console.log("Compiling the menu bar icon…");
      const build = Bun.spawn(
        ["swiftc", "-O", "-o", binary, resolve(import.meta.dir, "../menubar/PalkaMenu.swift")],
        { stdout: "inherit", stderr: "inherit" },
      );
      if ((await build.exited) !== 0) fail("compile failed");
      rmSync(join(DATA_DIR, "lam-menubar"), { force: true }); // binary name before the Palka rename
      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${MENU_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(binary)}</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PALKA_PORT</key><string>${PORT}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict>
</plist>
`;
      mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
      writeFileSync(MENU_PLIST, plist);
      if (!(await loadAgent(domain, MENU_LABEL, MENU_PLIST))) fail(`launchctl could not load ${MENU_PLIST}`);
      console.log("✓ Menu bar icon installed. It will appear automatically at login.");
      return;
    }
    case "uninstall":
      await sh(["launchctl", "bootout", `${domain}/${MENU_LABEL}`]);
      rmSync(MENU_PLIST, { force: true });
      rmSync(binary, { force: true });
      console.log("✓ Menu bar icon removed.");
      return;
    default:
      fail("usage: palka menubar install|uninstall");
  }
}

async function daemon(sub?: string) {
  switch (sub) {
    case "install": {
      const log = DAEMON_LOG;
      const running = await fetch(`${BASE}/api/apps`)
        .then((r) => (r.ok ? (r.json() as Promise<App[]>) : []))
        .then((apps) => apps.filter((a) => a.status !== "stopped"))
        .catch(() => [] as App[]);
      const res = await installDaemonAutostart();
      if (!res.ok) fail(res.error ?? "could not install daemon autostart");
      console.log(`✓ Daemon installed. It will start automatically at login.`);
      console.log(`  Dashboard: ${BASE}\n  Daemon log: ${log}`);
      if (running.length) {
        console.log(`  The daemon restarted; these apps were stopped: ${running.map((a) => a.name).join(", ")}`);
      }
      return;
    }
    case "uninstall":
      await uninstallDaemonAutostart();
      console.log("✓ Daemon autostart removed.");
      return;
    case "status": {
      const st = await autostartStatus();
      const up = await fetch(`${BASE}/api/apps`).then(
        (r) => r.ok,
        () => false,
      );
      const label = platform.id === "win32" ? "Windows Startup" : "launchd";
      console.log(`Autostart (${label}): ${isAutostartInstalled() ? (st.managed ? "installed & managed" : "installed") : "not installed"}`);
      console.log(`Daemon: ${up ? `running at ${BASE}` : "not running"}`);
      return;
    }
    default:
      fail("usage: palka daemon install|uninstall|status");
  }
}

function uninstallCommand(argv: string[]) {
  const { flags } = parse(argv, ["yes", "purge", "keep-data"]);
  if (flags.purge && flags["keep-data"]) fail("use --purge or --keep-data, not both");
  const interactive = process.stdin.isTTY;
  const ask = (question: string) => {
    const answer = prompt(`${question} [y/N]`) ?? "";
    return /^y(es)?$/i.test(answer.trim());
  };

  const p = uninstaller.plan();
  const nothing = !p.bundles.length && !p.links.length && !p.jobs.length && !p.data.length && !p.library.length;
  if (nothing) return console.log("Palka is not installed on this computer. Nothing to remove.");

  console.log("This removes Palka from this computer:");
  if (p.jobs.length) console.log("  • stops the daemon, with every app and online preview it runs");
  for (const label of p.jobs) console.log(`  • background service  ${label}`);
  for (const bundle of p.bundles) console.log(`  • app                 ${bundle}`);
  for (const link of p.links) console.log(`  • command             ${link}`);
  console.log("Your project folders are not touched.\n");
  if (!flags.yes) {
    if (!interactive) fail("not a terminal; run again with --yes to confirm");
    if (!ask("Remove Palka?")) return console.log("Nothing was removed.");
  }

  let purge = flags.purge === true;
  if (!purge && !flags["keep-data"] && p.data.length) {
    if (interactive) {
      console.log("\nYour data: the app list, deploy targets, logs, and deploy passwords in the Keychain.");
      for (const dir of uninstaller.keptData(p)) console.log(`  ${dir}`);
      purge = ask("Delete your data as well? Keep it to pick up where you left off after reinstalling.");
    }
  }

  console.log("");
  let failed = false;
  uninstaller.run(p, purge, (step) => {
    failed ||= !step.ok;
    console.log(`${step.ok ? "✓" : "✗"} ${step.text}`);
  });

  if (!purge && p.data.length) {
    console.log("\nYour data was kept:");
    for (const dir of uninstaller.keptData(p)) console.log(`  ${dir}`);
    console.log("Delete it later with:  rm -rf <folder>  (Keychain passwords: service com.dwindi.palka)");
  }
  if (p.tunnel) {
    console.log(`\nThe Cloudflare tunnel Palka created (${p.tunnel.id}) is still in your Cloudflare account,`);
    if (p.tunnel.routed.length) console.log(`with DNS records for: ${p.tunnel.routed.join(", ")}.`);
    console.log("Remove it in the Cloudflare dashboard or with:  cloudflared tunnel delete localapp-manager");
  }
  if (failed) fail("some steps did not finish; see above.");
  console.log("\nPalka is uninstalled.");
}

async function migrateCommand(args: string[]) {
  const json = args.includes("--json");
  const state = await migration.check();
  if (args.includes("--check")) {
    if (json) console.log(JSON.stringify(state));
    else if (!state.needed) console.log("Nothing to migrate.");
    else {
      console.log("To migrate:");
      if (state.legacyHome) console.log(`  data      ${state.from.home} → ${state.to.home}`);
      if (state.legacyPlist) console.log(`  launchd   ${state.from.label} → ${state.to.label}`);
      if (state.legacyMenu) console.log("  the old menu bar icon is removed");
      if (state.blocker) console.log(`\nCannot migrate yet: ${state.blocker}`);
    }
    return;
  }
  if (!state.needed) {
    if (json) console.log(JSON.stringify({ migrated: false, restarted: [], failed: [] }));
    else console.log("Nothing to migrate.");
    return;
  }
  if (state.blocker) {
    if (json) console.log(JSON.stringify({ migrated: false, restarted: [], failed: [], error: state.blocker }));
    else fail(state.blocker);
    process.exit(1);
  }
  if (!args.includes("--yes")) {
    console.log(`This stops the daemon (and the apps it runs), moves ${state.from.home} to ${state.to.home},`);
    console.log(`switches launchd to ${state.to.label}, then starts the daemon and the running apps again.`);
    const answer = prompt("Continue? [y/N]");
    if (!/^y(es)?$/i.test(answer?.trim() ?? "")) return;
  }
  let result: migration.Result;
  try {
    result = await migration.migrate(json ? () => {} : (line) => console.log(line));
  } catch (err: any) {
    result = { migrated: false, restarted: [], failed: [], error: err.message };
  }
  if (json) console.log(JSON.stringify(result));
  else if (result.error) console.error(`palka: ${result.error}${result.rolledBack ? " Everything was put back as it was." : ""}`);
  else {
    console.log("✓ Migrated.");
    if (result.restarted.length) console.log(`  Started again: ${result.restarted.join(", ")}`);
    if (result.failed.length) console.log(`  Did not start: ${result.failed.join(", ")}`);
  }
  if (result.error) process.exit(1);
}

/* ───────────────────────── deploy ───────────────────────── */

interface DeployPlan {
  id: string;
  targetId: string;
  remoteDir: string;
  outputDir: string;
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
  /** Rollback only: files of that release left out under today's rules. */
  withheld?: string[];
  warnings: Msg[];
  restore?: { id: string; at: string };
}

interface DeployEntry {
  id: string;
  at: string;
  status: "ok" | "failed" | "cancelled";
  uploaded: number;
  deleted: number;
  bytes: number;
  durationMs: number;
  remaining?: number;
  error?: Msg | string;
  verify?: { ok: boolean; message?: Msg | string };
  restoredFrom?: string;
}

interface DeployTargetView {
  id: string;
  name: string;
  isDefault?: boolean;
  siteUrl?: string;
  server: { name: string; protocol: string; host: string; user: string } | null;
  history: DeployEntry[];
  /** Snapshot ids are history entry ids. */
  snapshots: { ids: string[] };
  build: { supported: boolean; reason?: Msg; command?: string };
}

interface DeployState {
  phase: "idle" | "building" | "checking" | "uploading" | "verifying";
  targetId?: string;
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  current?: string;
}

const when = (iso: string) => {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** The release on the server now: the newest deploy that went through. */
const liveId = (t: DeployTargetView) => t.history.find((h) => h.status === "ok")?.id;

/** Releases that can be put back: ok deploys with a stored snapshot, newest first. */
const releases = (t: DeployTargetView) => t.history.filter((h) => h.status === "ok" && t.snapshots.ids.includes(h.id));

function historyCommand(app: App, target: DeployTargetView, json: boolean) {
  const live = liveId(target);
  const kept = new Set(releases(target).map((h) => h.id));
  if (json) {
    const rows = target.history.map((h) => ({
      id: h.id,
      at: h.at,
      status: h.status,
      uploaded: h.uploaded,
      deleted: h.deleted,
      live: h.id === live,
      restorable: kept.has(h.id) && h.id !== live,
      restoredFrom: h.restoredFrom,
    }));
    console.log(JSON.stringify({ ok: true, app: app.id, target: { id: target.id, name: target.name }, history: rows }));
    return;
  }
  if (!target.history.length) {
    console.log(`${app.name} → ${target.name}: no deploys yet.`);
    return;
  }
  console.log(`${app.name} → ${target.name}`);
  for (const h of target.history) {
    const note =
      h.id === live ? "live" : kept.has(h.id) ? "restorable" : h.status === "ok" ? "no snapshot" : "";
    const what = h.status === "ok" ? `${h.uploaded} uploaded, ${h.deleted} deleted` : h.status;
    const from = h.restoredFrom ? ` (restored ${when(h.restoredFrom)})` : "";
    console.log(`  ${h.id.slice(0, 8)}  ${when(h.at)}  ${note.padEnd(11)} ${what}${from}`);
  }
  console.log(`
Put one back: palka deploy ${app.id} --rollback <id>   (or --rollback previous)`);
}

/** "previous" or an id prefix → the release to put back. */
function pickRelease(target: DeployTargetView, query: string): DeployEntry {
  const live = liveId(target);
  const kept = releases(target).filter((h) => h.id !== live);
  if (query === "previous") {
    if (!kept.length) fail(`${target.name} has no earlier release to go back to.`);
    return kept[0]!;
  }
  const q = query.toLowerCase();
  const all = target.history.filter((h) => h.id.startsWith(q));
  if (all.length > 1) fail(`"${query}" matches several releases; give more of the id.`);
  const hit = all[0];
  if (!hit) fail(`no release matches "${query}". See: palka deploy <app> --history`);
  if (hit.id === live) fail(`${hit.id.slice(0, 8)} is the live release already.`);
  if (hit.status !== "ok") fail(`${hit.id.slice(0, 8)} did not finish (${hit.status}); only completed deploys can be put back.`);
  if (!kept.includes(hit)) fail(`the snapshot of ${hit.id.slice(0, 8)} is no longer kept.`);
  return hit;
}

const size = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;

/**
 * Deploys through the same daemon endpoints the dashboard uses, so history,
 * progress and every safety check are shared: without --yes it only previews.
 */
async function deployCommand(argv: string[]) {
  const { args, flags } = parse(
    argv,
    ["yes", "json", "no-build", "overwrite", "allow-public", "history"],
    ["target", "confirm", "rollback"],
  );
  const json = flags.json === true;
  jsonErrors = json;
  const say = (line = "") => !json && console.log(line);
  if (!args[0]) fail("name an app");
  const app = findApp(await api<App[]>("/api/apps"), args[0]);
  const summary = await api<{ targets: DeployTargetView[]; state: DeployState }>(`/api/apps/${app.id}/deploy`);
  if (!summary.targets.length) fail(`${app.name} has no deploy target yet. Add one in the dashboard (Deploy tab).`);

  let target: DeployTargetView;
  if (typeof flags.target === "string") {
    const q = flags.target.toLowerCase();
    const match = summary.targets.filter((t) => t.id === q || t.name.toLowerCase() === q);
    const partial = match.length ? match : summary.targets.filter((t) => t.name.toLowerCase().includes(q));
    if (partial.length !== 1) {
      fail(`${partial.length ? `"${flags.target}" matches several targets` : `no target matches "${flags.target}"`}. Targets: ${summary.targets.map((t) => t.name).join(", ")}`);
    }
    target = partial[0]!;
  } else target = summary.targets.find((t) => t.isDefault) ?? summary.targets[0]!;
  if (flags.history) return historyCommand(app, target, json);
  if (!target.server) fail(`the server of target "${target.name}" was removed. Pick another one in the dashboard.`);

  // A rollback re-sends a stored release: no build, so an app that can't build any more can still go back.
  const rollback = typeof flags.rollback === "string" ? pickRelease(target, flags.rollback) : undefined;
  if (!rollback && !target.build.supported) fail(formatMsg(target.build.reason, "en"));
  const build = !rollback && !flags["no-build"] && !!target.build.command;
  if (!json) {
    console.error(rollback ? `→ restoring the release of ${when(rollback.at)}…` : build ? `→ ${target.build.command}` : "→ checking the output folder…");
  }
  const plan = await api<DeployPlan>(`/api/apps/${app.id}/deploy/plan`, "POST", {
    targetId: target.id,
    build,
    snapshotId: rollback?.id,
  });

  const folderName = plan.remoteDir.split("/").filter(Boolean).pop() ?? plan.remoteDir;
  const secrets = [
    ...plan.findings.map((f) => `${formatMsg({ code: f.kind }, "en")}${f.name ? ` (${f.name})` : ""} in ${f.file}`),
    ...plan.blocked.map((p) => `${p} must not be uploaded`),
  ];
  const needs: string[] = [];
  if (plan.publicVars.some((v) => v.danger) && !flags["allow-public"]) needs.push("--allow-public");
  if (plan.ack === "overwrite" && !flags.overwrite) needs.push("--overwrite");
  if (plan.ack === "type" && (typeof flags.confirm !== "string" || flags.confirm.trim() !== folderName)) needs.push(`--confirm ${folderName}`);
  const deployable = secrets.length === 0 && needs.length === 0;

  const preview = {
    app: app.id,
    target: { id: target.id, name: target.name },
    server: `${target.server.user}@${target.server.host}`,
    remoteDir: plan.remoteDir,
    outputDir: plan.outputDir,
    added: plan.added,
    changed: plan.changed,
    deleted: plan.deleted,
    uploadBytes: plan.uploadBytes,
    totalBytes: plan.totalBytes,
    skipped: plan.skipped,
    firstDeploy: plan.firstDeploy,
    folder: plan.folder,
    publicVars: plan.publicVars,
    warnings: plan.warnings.map((w) => formatMsg(w, "en")),
    blocked: secrets,
    rollback: rollback ? { id: rollback.id, at: rollback.at } : undefined,
    withheld: plan.withheld ?? [],
    needs,
    deployable,
  };

  say(
    rollback
      ? `Roll back ${app.name} → ${target.name} to ${rollback.id.slice(0, 8)} of ${when(rollback.at)}  (${preview.server}:${plan.remoteDir})`
      : `Deploy ${app.name} → ${target.name}  (${preview.server}:${plan.remoteDir})`,
  );
  say(`  ${plan.added.length} new, ${plan.changed.length} changed, ${plan.deleted.length} deleted · upload ${size(plan.uploadBytes)} of ${size(plan.totalBytes)}`);
  const list = (label: string, paths: string[]) => {
    for (const p of paths.slice(0, 8)) say(`    ${label} ${p}`);
    if (paths.length > 8) say(`    … ${paths.length - 8} more`);
  };
  list("+", plan.added);
  list("~", plan.changed);
  list("-", plan.deleted);
  if (plan.deleted.length) say("  Deleted files can still open for a while from a CDN cache (such as Cloudflare) or a browser.");
  if (plan.withheld?.length) {
    say(`  Not put back, on Palka's safety list or in .palkaignore now:`);
    list("×", plan.withheld);
  }
  if (plan.firstDeploy && plan.folder !== "empty") {
    say(`  First deploy into a folder that already holds ${plan.folderCount} item(s) (${plan.folder}). Palka only ever deletes files it uploaded.`);
  }
  for (const v of plan.publicVars) say(`  ${v.danger ? "!" : "·"} public variable ${v.name}=${v.masked} (${v.files.join(", ")})`);
  for (const w of preview.warnings) say(`  ! ${w}`);
  for (const s of secrets) say(`  ✗ ${s}`);

  if (!flags.yes) {
    if (json) console.log(JSON.stringify({ ok: deployable, stage: "preview", ...preview }));
    else if (secrets.length) say("\nBlocked: remove these from the build before deploying.");
    else if (plan.added.length + plan.changed.length + plan.deleted.length === 0) say("\nNothing changed since the last deploy.");
    else say(`\nRun again with --yes${needs.length ? ` ${needs.join(" ")}` : ""} to ${rollback ? "roll back" : "deploy"}.`);
    process.exit(secrets.length ? 1 : 0);
  }
  if (!deployable) {
    const error = secrets.length
      ? "blocked: the build holds files or values that must not be uploaded"
      : `confirm first: add ${needs.join(" ")}`;
    if (json) console.log(JSON.stringify({ ok: false, stage: "preview", error, ...preview }));
    console.error(`palka: ${error}${secrets.length && !json ? " (see above)." : ""}`);
    process.exit(1);
  }

  await api(`/api/apps/${app.id}/deploy/run`, "POST", {
    planId: plan.id,
    ack: { overwrite: flags.overwrite === true, typed: flags.confirm, publicVars: flags["allow-public"] === true },
  });
  let cancelling = false;
  process.on("SIGINT", () => {
    if (cancelling) process.exit(130);
    cancelling = true;
    if (!json) console.error("\nCancelling… (Ctrl+C again to leave it running in the daemon)");
    void fetch(`${BASE}/api/apps/${app.id}/deploy/cancel`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  });

  const tty = process.stderr.isTTY && !json;
  let entry: DeployEntry | undefined;
  while (!entry) {
    await Bun.sleep(500);
    const now = await api<{ targets: DeployTargetView[]; state: DeployState }>(`/api/apps/${app.id}/deploy`);
    entry = now.targets.find((t) => t.id === target.id)?.history.find((h) => h.id === plan.id);
    if (entry || !tty) continue;
    const s = now.state;
    const pct = s.bytesTotal ? Math.round((s.bytesDone / s.bytesTotal) * 100) : 0;
    const line = s.phase === "verifying" ? "verifying the site…" : `${s.done}/${s.total} · ${pct}% ${s.current ?? ""}`;
    process.stderr.write(`\r\x1b[K  ${line.slice(0, (process.stderr.columns || 80) - 3)}`);
  }
  if (tty) process.stderr.write("\r\x1b[K");

  const result = {
    status: entry.status,
    uploaded: entry.uploaded,
    deleted: entry.deleted,
    bytes: entry.bytes,
    durationMs: entry.durationMs,
    remaining: entry.remaining,
    error: entry.error ? formatMsg(entry.error, "en") : undefined,
    verify: entry.verify ? { ok: entry.verify.ok, message: formatMsg(entry.verify.message, "en") || undefined } : undefined,
  };
  if (json) console.log(JSON.stringify({ ok: entry.status === "ok", stage: "deploy", ...preview, result }));
  else if (entry.status === "ok") {
    say(`✓ ${rollback ? "Rolled back" : "Deployed"}: ${entry.uploaded} uploaded, ${entry.deleted} deleted, ${(entry.durationMs / 1000).toFixed(1)} s`);
    if (result.verify) say(result.verify.ok ? `  ✓ ${target.siteUrl} answers${result.verify.message ? ` (${result.verify.message})` : ""}` : `  ! ${result.verify.message}`);
  } else if (entry.status === "cancelled") say(`Cancelled. ${entry.remaining ?? 0} change(s) were not applied; deploy again to finish.`);
  else console.error(`palka: deploy failed: ${result.error}${entry.remaining ? ` (${entry.remaining} change(s) not applied)` : ""}`);
  process.exit(entry.status === "ok" ? 0 : 1);
}

async function selfUpdateCommand(args: string[]) {
  if (args.includes("--check")) {
    try {
      const { current, latest, newer } = await updater.available();
      console.log(newer ? `Palka ${latest.version} is available (you have ${current}).` : `Palka ${current} is up to date.`);
      if (newer && latest.notes) console.log(`\n${latest.notes}`);
    } catch (err: any) {
      fail(err.message);
    }
    return;
  }
  const ask = (m: updater.Manifest) => {
    if (args.includes("--yes")) return true;
    console.log(`Palka ${m.version} is available (you have ${updater.VERSION}).`);
    if (m.notes) console.log(`\n${m.notes}\n`);
    console.log("Installing restarts the daemon; running apps and online previews are started again (a quick-tunnel preview gets a new address).");
    return /^y(es)?$/i.test(prompt("Install now? [y/N]")?.trim() ?? "");
  };
  const stamp = (line: string) => console.log(process.env.PALKA_UPDATE_SPAWNED ? `[${new Date().toISOString()}] ${line}` : line);
  let result: updater.UpdateResult;
  try {
    result = await updater.selfUpdate(stamp, ask);
  } catch (err: any) {
    fail(err.message);
  }
  if (result.upToDate || result.error === "Cancelled.") return;
  if (result.error) console.error(`palka: ${result.error}`);
  else console.log(`✓ Updated Palka ${result.from} → ${result.to}.`);
  if (result.restarted.length) console.log(`  Started again: ${result.restarted.join(", ")}`);
  if (result.failed.length) console.log(`  Did not start: ${result.failed.join(", ")}`);
  for (const share of result.shares) {
    if (share.status === "failed") console.log(`  Online preview of ${share.name} did not come back. Reopen it from the dashboard.`);
    else if (share.before && share.before !== share.after) console.log(`  ${share.name} is online at a new address: ${share.after} (was ${share.before})`);
    else console.log(`  ${share.name} is online again: ${share.after}`);
  }
  if (result.error) process.exit(1);
}

const [command, ...rest] = process.argv.slice(2);

switch (command) {
  case "list":
  case "ls":
    table(await api<App[]>("/api/apps"));
    break;
  case "add": {
    const { args, flags } = parse(rest, [], ["name", "port", "group"]);
    const app = await api<App>("/api/apps", "POST", {
      path: resolve(args[0] ?? "."),
      name: flags.name,
      port: flags.port ? Number(flags.port) : undefined,
      group: flags.group,
    });
    console.log(`✓ ${app.name} registered on port ${app.port}. Start it: palka start ${app.id}`);
    break;
  }
  case "scan": {
    const { args, flags } = parse(rest, ["import"], ["group"]);
    if (!args[0]) fail("name the folder to scan");
    const found = await api<{ name: string; path: string; kind: "node" | "static"; framework?: string }[]>("/api/scan", "POST", {
      path: resolve(args[0]),
    });
    if (found.length === 0) {
      console.log("No new projects.");
      break;
    }
    for (const d of found) {
      if (!flags.import) {
        console.log(`${d.name}  (${d.framework ?? (d.kind === "static" ? "Static HTML" : "Node")})  ${d.path}`);
        continue;
      }
      const app = await api<App>("/api/apps", "POST", { path: d.path, group: flags.group });
      console.log(`✓ ${app.name} → port ${app.port}`);
    }
    if (!flags.import) console.log(`\n${found.length} project(s). Add --import to register them all.`);
    break;
  }
  case "start":
  case "stop":
  case "restart":
    await lifecycle(command, rest);
    break;
  case "logs":
    await logs(rest[0]);
    break;
  case "open": {
    if (!rest[0]) fail("name an app");
    const app = findApp(await api<App[]>("/api/apps"), rest[0]);
    await platform.desktop.openUrl(app.localUrl ?? `http://localhost:${app.port}`);
    break;
  }
  case "share": {
    const { args, flags } = parse(rest, ["qr"]);
    if (!args[0]) fail("name an app");
    const app = findApp(await api<App[]>("/api/apps"), args[0]);
    await api(`/api/apps/${app.id}/share`, "POST");
    for (let i = 0; i < 90; i++) {
      const fresh = (await api<App[]>("/api/apps")).find((a) => a.id === app.id);
      const share = fresh?.share;
      if (share?.status === "online") {
        const link = share.link ?? share.url;
        const access = fresh?.access;
        console.log(`✓ ${app.name} online (${share.mode}): ${link}`);
        if (access?.protected) console.log("  Protected: only this link opens it (anyone it is forwarded to gets in too).");
        else console.log("  Public: anyone with the address can open it.");
        if (access?.expiresAt) console.log(`  Turns off on its own: ${new Date(access.expiresAt).toLocaleString()}. Extend it from the Share panel; the link stays the same.`);
        if (flags.qr && link) printQr(link);
        process.exit(0);
      }
      if (!share || share.status === "error") fail(share?.error ? formatMsg(share.error, "en") : "share failed");
      await Bun.sleep(1000);
    }
    fail("the tunnel did not connect within 90 seconds");
  }
  case "unshare": {
    if (!rest[0]) fail("name an app");
    const app = findApp(await api<App[]>("/api/apps"), rest[0]);
    await api(`/api/apps/${app.id}/unshare`, "POST");
    console.log(`✓ ${app.name} is no longer shared.`);
    break;
  }
  case "deploy":
    await deployCommand(rest);
    break;
  case "rm":
  case "remove": {
    if (!rest[0]) fail("name an app");
    const app = findApp(await api<App[]>("/api/apps"), rest[0]);
    await api(`/api/apps/${app.id}`, "DELETE");
    console.log(`✓ ${app.name} removed from the list.`);
    break;
  }
  case "ui":
    await platform.desktop.openUrl(BASE);
    break;
  case "daemon":
    await daemon(rest[0]);
    break;
  case "menubar":
    await menubar(rest[0]);
    break;
  case "migrate":
    await migrateCommand(rest);
    break;
  case "self-update":
    await selfUpdateCommand(rest);
    break;
  case "uninstall":
    uninstallCommand(rest);
    break;
  case "version":
  case "--version":
  case "-v":
    console.log(updater.VERSION);
    break;
  case undefined:
  case "help":
  case "--help":
  case "-h":
    console.log(HELP);
    break;
  default:
    fail(`unknown command: ${command}. See "palka help".`);
}
