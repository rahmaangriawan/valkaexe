/**
 * Where Palka keeps its data, which service label it runs under, and which
 * credential service holds its passwords.
 */
import { existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { platform } from "../platform";

const env = process.env;
const set = (name: string) => (env[name] ? env[name] : undefined);

export const launchAgentPlist = (label: string) => join(homedir(), "Library/LaunchAgents", `${label}.plist`);

// ── Data folder ──

export const APP_HOME = set("PALKA_APP_HOME") ?? platform.appHome();
export const LEGACY_HOME = set("PALKA_LEGACY_HOME") ?? platform.legacyHome();

/** True when the old data folder is a real folder, not the symlink migration leaves behind. */
export function legacyHomeIsFolder(): boolean {
  try {
    return lstatSync(LEGACY_HOME).isDirectory();
  } catch {
    return false;
  }
}

export const HOME_DIR = set("PALKA_HOME") ?? (existsSync(APP_HOME) || !existsSync(LEGACY_HOME) ? APP_HOME : LEGACY_HOME);

// ── Daemon service label ──

export const APP_LABEL = set("PALKA_APP_LABEL") ?? "com.dwindi.palka.daemon";
export const LEGACY_LABEL = set("PALKA_LEGACY_LABEL") ?? "com.localapp-manager.daemon";
/** The standalone menu bar app of a macOS source install; the desktop app has its own menu bar/tray item. */
export const LEGACY_MENU_LABEL = set("PALKA_LEGACY_MENU_LABEL") ?? "com.localapp-manager.menubar";

export const DAEMON_LABEL =
  set("PALKA_DAEMON_LABEL") ??
  (platform.id === "darwin" && !existsSync(launchAgentPlist(APP_LABEL)) && existsSync(launchAgentPlist(LEGACY_LABEL))
    ? LEGACY_LABEL
    : APP_LABEL);

// ── Secret service ──

export const SECRET_SERVICE = set("PALKA_SECRET_SERVICE") ?? "com.dwindi.palka";
/**
 * Items are moved over from here one at a time, when they are first read.
 * A test instance that picks its own service never falls back to the real one.
 */
export const LEGACY_SECRET_SERVICE = set("PALKA_LEGACY_SECRET_SERVICE") ?? (set("PALKA_SECRET_SERVICE") ? null : "localapp-manager");

/** Variables a restarted/autostarted daemon has to inherit to resolve the same names as this process. */
export const PASSTHROUGH_ENV = [
  "PALKA_PORT",
  "PALKA_GATEWAY_PORT",
  "PALKA_HOME",
  "PALKA_DAEMON_LABEL",
  "PALKA_SECRET_SERVICE",
  "PALKA_APP_HOME",
  "PALKA_LEGACY_HOME",
  "PALKA_APP_LABEL",
  "PALKA_LEGACY_LABEL",
  "PALKA_LEGACY_MENU_LABEL",
  "PALKA_LEGACY_SECRET_SERVICE",
  "PALKA_RELEASE_BASE",
  "PALKA_RELEASE_PUBKEY",
];
