/**
 * Moving a macOS source install over to the names Palka.app uses.
 * On Windows, installs start directly on the Palka paths so migration is a no-op.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { platform } from "../platform";
import { daemonPlist, launchDomain } from "./autostart";
import { APP_HOME, APP_LABEL, LEGACY_HOME, LEGACY_LABEL, LEGACY_MENU_LABEL, launchAgentPlist, legacyHomeIsFolder } from "./paths";

const PORT = Number(process.env.PALKA_PORT) || 7777;
const API = `http://127.0.0.1:${PORT}`;

export interface Check {
  needed: boolean;
  legacyPlist: boolean;
  legacyHome: boolean;
  legacyMenu: boolean;
  running: boolean;
  foreign: boolean;
  blocker: string | null;
  from: { home: string; label: string };
  to: { home: string; label: string };
  port: number;
}

export async function launchctl(...args: string[]): Promise<{ code: number; out: string }> {
  if (platform.id !== "darwin") return { code: 1, out: "" };
  const proc = Bun.spawn(["launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out: out + err };
}

export async function jobPid(label: string): Promise<number | null> {
  const { code, out } = await launchctl("print", `${launchDomain()}/${label}`);
  if (code !== 0) return null;
  const pid = out.match(/^\s*pid = (\d+)/m);
  return pid ? Number(pid[1]) : null;
}

async function isUp(): Promise<boolean> {
  return fetch(`${API}/api/apps`, { signal: AbortSignal.timeout(2000) }).then(
    (r) => r.ok,
    () => false,
  );
}

export async function waitFor(up: boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await isUp()) === up) return true;
    await Bun.sleep(300);
  }
  return (await isUp()) === up;
}

export async function check(): Promise<Check> {
  if (platform.id !== "darwin") {
    return {
      needed: false,
      legacyPlist: false,
      legacyHome: false,
      legacyMenu: false,
      running: await isUp(),
      foreign: false,
      blocker: null,
      from: { home: LEGACY_HOME, label: LEGACY_LABEL },
      to: { home: APP_HOME, label: APP_LABEL },
      port: PORT,
    };
  }
  const legacyPlist = existsSync(launchAgentPlist(LEGACY_LABEL));
  const legacyHome = legacyHomeIsFolder();
  const legacyMenu = existsSync(launchAgentPlist(LEGACY_MENU_LABEL));
  const running = await isUp();
  const legacyJob = running ? await jobPid(LEGACY_LABEL) : null;
  const appJob = running ? await jobPid(APP_LABEL) : null;
  const foreign = running && legacyJob === null && appJob === null;
  const needed = legacyPlist || legacyHome || legacyMenu;

  let blocker: string | null = null;
  if (legacyHome && existsSync(APP_HOME)) {
    blocker = `Both ${LEGACY_HOME} and ${APP_HOME} exist. Keep one (move the other away) and try again.`;
  } else if (existsSync(LEGACY_HOME) && !legacyHome && !lstatSync(LEGACY_HOME).isSymbolicLink()) {
    blocker = `${LEGACY_HOME} is not a folder.`;
  } else if (needed && foreign) {
    blocker = `A Palka daemon that launchd did not start (from a terminal, probably) is answering on port ${PORT}. Stop it and try again.`;
  }

  return {
    needed,
    legacyPlist,
    legacyHome,
    legacyMenu,
    running,
    foreign,
    blocker,
    from: { home: LEGACY_HOME, label: LEGACY_LABEL },
    to: { home: APP_HOME, label: APP_LABEL },
    port: PORT,
  };
}

export interface Snapshot {
  running: { id: string; name: string }[];
  shared: { id: string; name: string; url?: string }[];
}

export async function snapshot(): Promise<Snapshot> {
  const apps = await fetch(`${API}/api/apps`)
    .then((r) => (r.ok ? (r.json() as Promise<any[]>) : []))
    .catch(() => [] as any[]);
  return {
    running: apps.filter((a) => a.status === "running" || a.status === "starting").map((a) => ({ id: a.id, name: a.name })),
    shared: apps.filter((a) => a.share && a.share.status !== "error").map((a) => ({ id: a.id, name: a.name, url: a.share.url })),
  };
}

const post = (path: string) =>
  fetch(API + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `http://localhost:${PORT}` },
    body: "{}",
  }).then(
    (r) => r.ok,
    () => false,
  );

export async function restore(snap: Snapshot): Promise<string[]> {
  const failed: string[] = [];
  for (const app of snap.running) if (!(await post(`/api/apps/${app.id}/start`))) failed.push(app.name);
  for (const app of snap.shared) {
    let ok = false;
    for (let i = 0; i < 60 && !ok; i++) {
      ok = await post(`/api/apps/${app.id}/share`);
      if (!ok) await Bun.sleep(500);
    }
    if (!ok) failed.push(`${app.name} (online preview)`);
  }
  return failed;
}

type Log = (line: string) => void;

async function removeLegacyMenu(log: Log) {
  if (existsSync(launchAgentPlist(LEGACY_MENU_LABEL))) {
    log("Removing the old menu bar icon…");
    await launchctl("bootout", `${launchDomain()}/${LEGACY_MENU_LABEL}`);
    rmSync(launchAgentPlist(LEGACY_MENU_LABEL), { force: true });
  }
  for (const name of ["palka-menubar", "lam-menubar"]) rmSync(join(APP_HOME, name), { force: true });
}

export interface Result {
  migrated: boolean;
  restarted: string[];
  failed: string[];
  error?: string;
  rolledBack?: boolean;
}

export async function migrate(log: Log = () => {}): Promise<Result> {
  const state = await check();
  if (!state.needed) return { migrated: false, restarted: [], failed: [] };
  if (state.blocker) throw new Error(state.blocker);

  const domain = launchDomain();
  if (!state.legacyPlist && !state.legacyHome) {
    await removeLegacyMenu(log);
    return { migrated: true, restarted: [], failed: [] };
  }
  const legacyPlistPath = launchAgentPlist(LEGACY_LABEL);
  const appPlistPath = launchAgentPlist(APP_LABEL);
  const legacyPlist = state.legacyPlist ? readFileSync(legacyPlistPath, "utf8") : null;
  const hadAppPlist = existsSync(appPlistPath);
  const oldAppPlist = hadAppPlist ? readFileSync(appPlistPath, "utf8") : null;

  const snap = state.running ? await snapshot() : { running: [], shared: [] };
  if (snap.running.length) log(`Running apps: ${snap.running.map((a) => a.name).join(", ")}`);

  if (state.running) {
    log("Stopping the old daemon…");
    await launchctl("bootout", `${domain}/${LEGACY_LABEL}`);
    await launchctl("bootout", `${domain}/${APP_LABEL}`);
    if (!(await waitFor(false, 20_000))) throw new Error(`The old daemon is still answering on port ${PORT}.`);
  } else {
    await launchctl("bootout", `${domain}/${LEGACY_LABEL}`);
  }

  let moved = false;
  let wroteAppPlist = false;
  let removedLegacyPlist = false;
  try {
    if (state.legacyHome) {
      log(`Moving ${LEGACY_HOME} to ${APP_HOME}…`);
      mkdirSync(dirname(APP_HOME), { recursive: true });
      renameSync(LEGACY_HOME, APP_HOME);
      moved = true;
      symlinkSync(APP_HOME, LEGACY_HOME);
    }

    log(`Installing the LaunchAgent ${APP_LABEL}…`);
    mkdirSync(dirname(appPlistPath), { recursive: true });
    writeFileSync(appPlistPath, daemonPlist({ label: APP_LABEL, home: APP_HOME, omit: ["PALKA_HOME", "PALKA_DAEMON_LABEL"] }));
    wroteAppPlist = true;
    if (legacyPlist !== null) {
      rmSync(legacyPlistPath, { force: true });
      removedLegacyPlist = true;
    }

    log("Starting the daemon…");
    let loaded = false;
    for (let i = 0; i < 10 && !loaded; i++) {
      if (i) await Bun.sleep(500);
      loaded = (await launchctl("bootstrap", domain, appPlistPath)).code === 0;
    }
    if (!loaded) throw new Error(`launchctl could not load ${appPlistPath}.`);
    if (!(await waitFor(true, 30_000))) throw new Error(`The daemon did not answer on port ${PORT} after the move.`);
    if (process.env.PALKA_MIGRATE_TEST_FAIL) throw new Error("PALKA_MIGRATE_TEST_FAIL is set.");
  } catch (err: any) {
    log(`Failed: ${err.message} Putting everything back…`);
    await launchctl("bootout", `${domain}/${APP_LABEL}`);
    await waitFor(false, 10_000);
    if (wroteAppPlist) {
      if (oldAppPlist !== null) writeFileSync(appPlistPath, oldAppPlist);
      else rmSync(appPlistPath, { force: true });
    }
    if (removedLegacyPlist && legacyPlist !== null) writeFileSync(legacyPlistPath, legacyPlist);
    if (moved) {
      try {
        if (lstatSync(LEGACY_HOME).isSymbolicLink()) unlinkSync(LEGACY_HOME);
      } catch {}
      renameSync(APP_HOME, LEGACY_HOME);
    }
    let failed: string[] = [];
    if (legacyPlist !== null && state.running) {
      await launchctl("bootstrap", domain, legacyPlistPath);
      if (await waitFor(true, 30_000)) failed = await restore(snap);
      else failed = snap.running.map((a) => a.name);
    }
    return { migrated: false, restarted: [], failed, error: err.message, rolledBack: true };
  }

  await removeLegacyMenu(log);

  if (snap.running.length || snap.shared.length) log("Starting the apps again…");
  const failed = await restore(snap);
  const restarted = [...snap.running.map((a) => a.name), ...snap.shared.map((a) => `${a.name} (online preview)`)].filter(
    (n) => !failed.includes(n),
  );

  mkdirSync(APP_HOME, { recursive: true });
  writeFileSync(
    join(APP_HOME, "migrated.json"),
    JSON.stringify({ at: new Date().toISOString(), from: state.from, to: state.to, restarted, failed }, null, 2),
  );
  return { migrated: true, restarted, failed };
}
