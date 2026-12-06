import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E } from "../shared/messages";
import { HOME_DIR } from "./paths";

export { HOME_DIR };

export type AppKind = "node" | "static";
export type PackageManager = "bun" | "npm" | "pnpm" | "yarn";

export interface AppConfig {
  id: string;
  name: string;
  path: string;
  kind: AppKind;
  port: number;
  pm?: PackageManager;
  framework?: string;
  /** package.json script to run (node apps). */
  script?: string;
  /** Full command override. `{port}` is replaced with the app's port. */
  command?: string;
  group?: string;
  /** Subdomain on the Cloudflare domain when shared; the app id when unset. */
  subdomain?: string;
  /** Start this app when the daemon starts. */
  autostart?: boolean;
  /** Where this app can be deployed (FTP/SFTP). */
  deployTargets?: DeployTarget[];
  createdAt: string;
}

export interface DeployTarget {
  id: string;
  /** "Production", "Staging" */
  name: string;
  serverId: string;
  remoteDir: string;
  siteUrl?: string;
  /** null = no build step; undefined = detected. */
  buildScript?: string | null;
  /** Relative to the app folder; undefined = detected. */
  outputDir?: string;
  exclude?: string[];
  /** Ship *.map files too (off by default). */
  includeMaps?: boolean;
  isDefault?: boolean;
}

const FILE = join(HOME_DIR, "apps.json");

let apps: AppConfig[] = load();

function load(): AppConfig[] {
  try {
    const data = JSON.parse(readFileSync(FILE, "utf8"));
    return Array.isArray(data.apps) ? data.apps : [];
  } catch (err: any) {
    if (err?.code === "ENOENT") return [];
    throw E("file.read", { file: FILE, error: String(err.message) });
  }
}

function save() {
  mkdirSync(HOME_DIR, { recursive: true });
  const tmp = FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify({ apps }, null, 2));
  renameSync(tmp, FILE);
}

export function listApps(): AppConfig[] {
  return apps;
}

export function getApp(id: string): AppConfig | undefined {
  return apps.find((a) => a.id === id);
}

export function makeId(name: string): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "app";
  let id = base;
  // The id doubles as the default subdomain, so it must not match a custom one either.
  for (let n = 2; apps.some((a) => a.id === id || a.subdomain === id); n++) id = `${base}-${n}`;
  return id;
}

export function addApp(app: AppConfig) {
  apps = [...apps, app];
  save();
}

export function updateApp(id: string, patch: Partial<AppConfig>): AppConfig {
  const current = getApp(id);
  if (!current) throw E("app.notFound");
  const next = { ...current, ...patch, id };
  apps = apps.map((a) => (a.id === id ? next : a));
  save();
  return next;
}

export function removeApp(id: string) {
  apps = apps.filter((a) => a.id !== id);
  save();
}
