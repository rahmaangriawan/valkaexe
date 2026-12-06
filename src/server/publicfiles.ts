import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Which files in a project may leave the Mac: served by the static server
 * (and so by a share) or uploaded by deploy. One rule set for both.
 *
 * 1. A fixed safe list nobody can turn off: dotfiles (except .htaccess and
 *    .well-known), VCS and editor folders, node_modules, private keys,
 *    database dumps, backup copies.
 * 2. Defaults a project may re-allow: archives and logs.
 * 3. `.palkaignore` in the project folder, gitignore syntax, for the rest.
 *
 * `.gitignore` is not read: it says what stays out of the repo, not what may
 * be public (it ignores dist/ and keeps composer.json).
 */

export const IGNORE_FILE = ".palkaignore";

/** Folders that never ship, wherever they are. */
export const NEVER_DIRS = new Set(["node_modules", ".git", ".svn", ".hg", ".idea", ".vscode", ".claude", ".localapp-manager"]);

/** Dotfiles that belong on a web server. `path` is relative, directories end in "/". */
export const allowedDot = (path: string) =>
  path === ".htaccess" || path.endsWith("/.htaccess") || path.startsWith(".well-known/") || path.includes("/.well-known/");

/**
 * Never public, dot or not, and .palkaignore cannot re-allow them: private
 * keys, database dumps and editor/backup copies (config.php.bak shows source).
 */
const SECRET_FILE =
  /(^|\/)(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|[^/]+\.(pem|key|p12|pfx|jks|keystore|sql|sqlite|sqlite3|db|bak|old|orig|swp|swo)|[^/]+~)$/i;
export const isSecretFile = (path: string) => SECRET_FILE.test(path);

/**
 * Left out unless .palkaignore re-allows them with "!" (e.g. `!downloads/*.zip`):
 * archives are usually site backups, logs show paths and errors. Not `*.gz`,
 * which build tools use for precompressed assets.
 */
export const DEFAULT_IGNORE = ["*.zip", "*.tar", "*.tar.gz", "*.tgz", "*.rar", "*.7z", "*.log"];

/* ───────────────────────── .palkaignore ───────────────────────── */

interface Rule {
  re: RegExp;
  negate: boolean;
  dirOnly: boolean;
}

/** One gitignore line → a regex over a path relative to the ignore file's folder. */
function compile(raw: string): Rule | null {
  let line = raw.replace(/(?<!\\)\s+$/, "");
  if (!line || line.startsWith("#")) return null;
  let negate = false;
  if (line.startsWith("!")) {
    negate = true;
    line = line.slice(1);
  } else if (line.startsWith("\\")) line = line.slice(1);
  const dirOnly = line.endsWith("/");
  line = line.replace(/\/+$/, "");
  if (!line) return null;
  // A slash anywhere but the end anchors the pattern to the project folder.
  const anchored = line.includes("/");
  line = line.replace(/^\//, "");
  let re = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "*" && line[i + 1] === "*") {
      const atStart = i === 0 || line[i - 1] === "/";
      const atEnd = i + 2 === line.length || line[i + 2] === "/";
      if (atStart && atEnd) {
        if (i + 2 === line.length) re += ".*";
        else re += "(?:.*/)?";
        i += 2; // skip "**" and the "/" after it
        continue;
      }
      re += "[^/]*";
      i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = line.indexOf("]", i + 1);
      if (end === -1) re += "\\[";
      else {
        re += "[" + line.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\") + "]";
        i = end;
      }
    } else if (c === "\\" && i + 1 < line.length) re += "\\" + line[++i];
    else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return { re: new RegExp((anchored ? "^" : "^(?:.*/)?") + re + "$"), negate, dirOnly };
}

export function parseIgnore(text: string): Rule[] {
  return text.split(/\r?\n/).map(compile).filter((r): r is Rule => r !== null);
}

/** The last rule that matches decides, as in git. */
function matchOne(rules: Rule[], path: string, isDir: boolean): boolean {
  let hit = false;
  for (const r of rules) if ((!r.dirOnly || isDir) && r.re.test(path)) hit = !r.negate;
  return hit;
}

export type Ignore = (path: string, isDir: boolean) => boolean;

/** As in git, a file inside an ignored folder stays ignored, whatever comes after. */
export function matcher(rules: Rule[]): Ignore {
  return (path, isDir) => {
    const parts = path.split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i++) if (matchOne(rules, parts.slice(0, i).join("/"), true)) return true;
    return matchOne(rules, parts.join("/"), isDir);
  };
}

const DEFAULTS = parseIgnore(DEFAULT_IGNORE.join("\n"));

const cache = new Map<string, { mtime: number; ignore: Ignore }>();

/** The project's `.palkaignore`, re-read when it changes. Paths are relative to `projectDir`. */
export function loadIgnore(projectDir: string): Ignore {
  const file = join(projectDir, IGNORE_FILE);
  let mtime = 0;
  try {
    mtime = existsSync(file) ? statSync(file).mtimeMs : 0;
  } catch {}
  const hit = cache.get(file);
  if (hit && hit.mtime === mtime) return hit.ignore;
  let own = "";
  if (mtime) {
    try {
      own = readFileSync(file, "utf8");
    } catch {}
  }
  // Defaults first, so a "!" line in the project's file wins.
  const ignore = matcher([...DEFAULTS, ...parseIgnore(own)]);
  cache.set(file, { mtime, ignore });
  return ignore;
}

/**
 * May the static server hand out this path? `rel` is relative to the served
 * folder, which is the project folder. Refusals look like a plain 404.
 */
export function servable(projectDir: string, rel: string, isDir: boolean): boolean {
  const parts = rel.split("/").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const name = parts[i]!;
    const dir = i < parts.length - 1 || isDir;
    if (NEVER_DIRS.has(name) && dir) return false;
    if (name.startsWith(".") && !allowedDot(parts.slice(0, i + 1).join("/") + (dir ? "/" : ""))) return false;
  }
  if (!isDir && isSecretFile(parts.join("/"))) return false;
  return !loadIgnore(projectDir)(parts.join("/"), isDir);
}

/* ───────────────────────── template ───────────────────────── */

const TEMPLATE: Record<"id" | "en", string> = {
  en: `# .palkaignore: files Palka never serves (local preview, share) or uploads (deploy).
# Same syntax as .gitignore. A pattern with a "/" is relative to this folder.
#
# Always blocked, no need to list them here:
#   dotfiles such as .env and .git/ (except .htaccess and .well-known/),
#   node_modules/, private keys (*.pem, *.key, id_rsa),
#   database dumps (*.sql, *.sqlite, *.db), backups (*.bak, *.old, *.orig, *~).
#
# Left out by default, re-allow with "!":
#   archives (*.zip, *.tar.gz, *.rar, *.7z) and logs (*.log).
#   e.g. !downloads/*.zip
#
# Your own, for example:
# drafts/
# *.psd
# /notes.md
`,
  id: `# .palkaignore: file yang tidak pernah disajikan Palka (preview lokal, share) atau diunggah (deploy).
# Sintaksnya sama dengan .gitignore. Pola yang mengandung "/" relatif ke folder ini.
#
# Selalu diblokir, tidak perlu ditulis di sini:
#   dotfile seperti .env dan .git/ (kecuali .htaccess dan .well-known/),
#   node_modules/, kunci privat (*.pem, *.key, id_rsa),
#   dump database (*.sql, *.sqlite, *.db), backup (*.bak, *.old, *.orig, *~).
#
# Dilewati secara default, buka lagi dengan "!":
#   arsip (*.zip, *.tar.gz, *.rar, *.7z) dan log (*.log).
#   contoh: !downloads/*.zip
#
# Tambahan Anda, misalnya:
# drafts/
# *.psd
# /notes.md
`,
};

export const hasIgnoreFile = (projectDir: string) => existsSync(join(projectDir, IGNORE_FILE));

/** Writes the commented template unless the file exists. Returns its path. */
export function ensureIgnoreFile(projectDir: string, lang: "id" | "en"): string {
  const file = join(projectDir, IGNORE_FILE);
  if (!existsSync(file)) writeFileSync(file, TEMPLATE[lang], { flag: "wx" });
  return file;
}
