/**
 * Starting the daemon at login (launchd LaunchAgent on macOS, HKCU Run / Tray on Windows).
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { platform } from "../platform";
import { DAEMON_LABEL, HOME_DIR, PASSTHROUGH_ENV, launchAgentPlist } from "./paths";

export { DAEMON_LABEL };
export const DAEMON_PLIST = launchAgentPlist(DAEMON_LABEL);
export const DAEMON_LOG = join(HOME_DIR, "daemon.log");

const COMPILED = platform.isCompiled(import.meta.dir);
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const launchDomain = () => `gui/${process.getuid!()}`;

export function programArguments(): string[] {
  return COMPILED ? [process.execPath, "daemon", "run"] : [process.execPath, resolve(import.meta.dir, "index.ts")];
}

export function daemonPath(): string {
  return platform.daemonBasePath();
}

export function daemonEnv(omit?: string[]): Record<string, string> {
  const env: Record<string, string> = {
    PATH: daemonPath(),
    HOME: homedir(),
    NODE_ENV: "production",
  };
  if (platform.id === "darwin") env.SHELL = process.env.SHELL ?? "/bin/zsh";
  for (const name of PASSTHROUGH_ENV) {
    if (process.env[name] && !omit?.includes(name)) env[name] = process.env[name]!;
  }
  return env;
}

export interface PlistOptions {
  label?: string;
  home?: string;
  omit?: string[];
}

export function daemonPlist(opts: PlistOptions = {}): string {
  const label = opts.label ?? DAEMON_LABEL;
  const home = opts.home ?? HOME_DIR;
  const log = join(home, "daemon.log");
  const env = daemonEnv(opts.omit);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${programArguments()
  .map((a) => `    <string>${xml(a)}</string>`)
  .join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(COMPILED ? home : resolve(import.meta.dir, "../.."))}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env)
  .map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`)
  .join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

export function writeDaemonPlist(): string {
  mkdirSync(HOME_DIR, { recursive: true });
  mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
  writeFileSync(DAEMON_PLIST, daemonPlist());
  return DAEMON_PLIST;
}

export function removeDaemonPlist() {
  rmSync(DAEMON_PLIST, { force: true });
}

export function autostartWorkDir(home = HOME_DIR): string {
  return COMPILED ? home : resolve(import.meta.dir, "../..");
}

export function autostartStatus() {
  return platform.autostart.status(HOME_DIR, DAEMON_LABEL);
}

export function setAutostart(enabled: boolean) {
  return platform.autostart.setEnabled(enabled, {
    homeDir: HOME_DIR,
    daemonLabel: DAEMON_LABEL,
    execArgs: programArguments(),
    workDir: autostartWorkDir(),
    passthroughEnv: daemonEnv(),
  });
}

export function installDaemonAutostart() {
  return platform.autostart.installDaemon({
    homeDir: HOME_DIR,
    daemonLabel: DAEMON_LABEL,
    execArgs: programArguments(),
    workDir: autostartWorkDir(),
    passthroughEnv: daemonEnv(),
  });
}

export function uninstallDaemonAutostart() {
  return platform.autostart.uninstallDaemon({
    homeDir: HOME_DIR,
    daemonLabel: DAEMON_LABEL,
  });
}

export const isAutostartInstalled = () => existsSync(DAEMON_PLIST) || platform.autostart.isInstalled(DAEMON_LABEL);
