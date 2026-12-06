import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { AppConfig, AppKind, PackageManager } from "./registry";
import { E } from "../shared/messages";

export interface Detection {
  path: string;
  name: string;
  kind: AppKind;
  pm?: PackageManager;
  framework?: string;
  scripts: Record<string, string>;
  script?: string;
}

const SCRIPT_PREFERENCE = ["dev", "start", "serve", "preview"];

const FRAMEWORKS: [dep: string, label: string][] = [
  ["next", "Next.js"],
  ["nuxt", "Nuxt"],
  ["astro", "Astro"],
  ["@sveltejs/kit", "SvelteKit"],
  ["@remix-run/dev", "Remix"],
  ["gatsby", "Gatsby"],
  ["react-scripts", "Create React App"],
  ["vite", "Vite"],
];

export function readPackageJson(dir: string): any | null {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

export function detectPm(dir: string): PackageManager {
  if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return "bun";
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(dir, "yarn.lock"))) return "yarn";
  return "npm";
}

function cleanFolder(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  return resolve(trimmed);
}

export function detect(path: string): Detection {
  const dir = cleanFolder(path);
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
    throw E("detect.folderMissing", { dir: path || dir });
  }
  const pkg = readPackageJson(dir);
  const scripts: Record<string, string> = pkg?.scripts ?? {};
  const name = (typeof pkg?.name === "string" && pkg.name.replace(/^@[^/]+\//, "")) || basename(dir);

  if (pkg && Object.keys(scripts).length > 0) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const framework = FRAMEWORKS.find(([dep]) => dep in deps)?.[1];
    const script = SCRIPT_PREFERENCE.find((s) => s in scripts) ?? Object.keys(scripts)[0];
    return { path: dir, name, kind: "node", pm: detectPm(dir), framework, scripts, script };
  }

  const hasHtml = readdirSync(dir).some((f) => f.toLowerCase().endsWith(".html"));
  if (hasHtml) return { path: dir, name, kind: "static", framework: "Static HTML", scripts: {} };

  throw E("detect.nothing");
}

const SCAN_SKIP = new Set(["node_modules", "dist", "build", "out", "vendor", "coverage", "public"]);
const SCAN_LIMIT = 200;

export function scan(root: string, maxDepth = 3): Detection[] {
  const start = cleanFolder(root);
  if (!start || !existsSync(start) || !statSync(start).isDirectory()) {
    throw E("detect.folderMissing", { dir: root || start });
  }
  const found: Detection[] = [];
  const walk = (dir: string, depth: number) => {
    if (found.length >= SCAN_LIMIT) return;
    try {
      const d = detect(dir);
      if (d.kind === "node" || existsSync(join(dir, "index.html"))) {
        found.push(d);
        return;
      }
    } catch {
      // not a project; look inside
    }
    if (depth >= maxDepth) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries.sort()) {
      if (entry.startsWith(".") || SCAN_SKIP.has(entry)) continue;
      const child = join(dir, entry);
      try {
        if (statSync(child).isDirectory()) walk(child, depth + 1);
      } catch {
        // broken symlink or unreadable entry
      }
    }
  };
  walk(start, 0);
  return found;
}

function portArgs(scriptBody: string, port: number): string {
  if (/&&|\|\||;|\bconcurrently\b|\bnpm-run-all\b|\brun-p\b/.test(scriptBody)) return "";
  const bin = scriptBody.trim().split(/\s+/)[0];
  switch (bin) {
    case "vite":
      return `--port ${port} --strictPort`;
    case "astro":
    case "nuxt":
    case "nuxi":
      return `--port ${port}`;
    case "next":
    case "gatsby":
      return `-p ${port}`;
    default:
      return "";
  }
}

export function buildCommand(app: AppConfig): string {
  if (app.command?.trim()) return app.command.replaceAll("{port}", String(app.port));
  if (!app.script) throw E("app.noScript");
  const pm = app.pm ?? "npm";
  const body = readPackageJson(app.path)?.scripts?.[app.script];
  if (typeof body !== "string") {
    throw E("app.scriptMissing", { script: app.script });
  }
  const args = portArgs(body, app.port);
  const run = `${pm} run ${app.script}`;
  if (!args) return run;
  return pm === "npm" ? `${run} -- ${args}` : `${run} ${args}`;
}
