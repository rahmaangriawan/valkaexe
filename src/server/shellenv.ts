/**
 * The PATH apps are started with.
 *
 * On macOS, a daemon started by launchd gets a bare PATH without nvm/fnm from ~/.zshrc.
 * On Windows, a background process can miss newly installed User/Machine PATH entries.
 * So the daemon reads the OS user PATH once (via login shell on macOS or Registry on
 * Windows) and caches it in path.json; manual PATH overrides both.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { platform } from "../platform";
import { HOME_DIR } from "./paths";

const FILE = join(HOME_DIR, "path.json");
/** Tools shown in the settings so a wrong PATH is easy to spot. */
const TOOLS = ["node", "npm", "pnpm", "yarn", "bun", "cloudflared"];

interface Saved {
  shellPath?: string;
  shell?: string;
  checkedAt?: string;
  error?: string;
  manual?: string;
}

const BASE_PATH = platform.daemonBasePath();
const DELIM = platform.delimiter;

let saved: Saved = load();
let pending: Promise<void> | null = null;

function load(): Saved {
  try {
    return JSON.parse(readFileSync(FILE, "utf8"));
  } catch {
    return {};
  }
}

function save() {
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(FILE + ".tmp", JSON.stringify(saved, null, 2));
  renameSync(FILE + ".tmp", FILE);
}

const split = (p: string) => p.split(DELIM).map((x) => x.trim()).filter(Boolean);

/** First occurrence wins; later duplicates are dropped (case-insensitive on Windows). */
function join_(...paths: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of paths.flatMap(split)) {
    const key = platform.id === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out.join(DELIM);
}

export type PathSource = "manual" | "shell" | "launchd";

export function source(): PathSource {
  return saved.manual ? "manual" : saved.shellPath ? "shell" : "launchd";
}

/** The PATH apps run with. The base folders stay at the end so system tools are always found. */
export function effectivePath(): string {
  return join_(saved.manual || saved.shellPath || "", BASE_PATH);
}

/** True when apps can skip the login profile, because PATH already is what the user's terminal has. */
export function hasUserPath(): boolean {
  return source() !== "launchd";
}

export function shellArgs(command: string): string[] {
  return platform.shellArgs(command, hasUserPath());
}

function apply() {
  process.env.PATH = effectivePath();
}

/** Reads user PATH from login shell / Windows Registry. Concurrent calls share one run. */
export function refresh(): Promise<void> {
  pending ??= platform
    .readUserShellPath(BASE_PATH)
    .then(
      ({ path, shell }) => {
        saved = { ...saved, shellPath: path, shell, checkedAt: new Date().toISOString(), error: undefined };
      },
      (err: Error) => {
        saved = { ...saved, shell: platform.defaultShell(), checkedAt: new Date().toISOString(), error: err.message };
      },
    )
    .then(() => {
      save();
      apply();
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

export function setManual(path: string | null) {
  const value = path ? join_(path) : "";
  saved = { ...saved, manual: value || undefined };
  save();
  apply();
}

export function init() {
  apply();
  void refresh();
}

export function info() {
  const path = effectivePath();
  const tools: Record<string, string | null> = {};
  for (const tool of TOOLS) tools[tool] = Bun.which(tool, { PATH: path });
  return {
    source: source(),
    delimiter: DELIM,
    path: split(path),
    shell: saved.shell ?? platform.defaultShell(),
    shellPath: saved.shellPath ?? null,
    manual: saved.manual ?? null,
    checkedAt: saved.checkedAt ?? null,
    error: saved.error ?? null,
    refreshing: pending !== null,
    tools,
  };
}
