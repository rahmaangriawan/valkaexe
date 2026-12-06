import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AutostartInfo, PlatformAdapter, ProcUsage, SpawnOptions } from "./types";

const MARK = "__PALKA_PATH__";
const SHELL_TIMEOUT_MS = 8000;

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const quote = (s: string) => `"${s.replace(/(["\\])/g, "\\$1")}"`;
const launchDomain = () => `gui/${process.getuid!()}`;
const plistPath = (label: string) => join(homedir(), "Library/LaunchAgents", `${label}.plist`);

async function runText(cmd: string[], timeoutMs = 3000): Promise<{ code: number; out: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    return { code: await proc.exited, out };
  } catch {
    return { code: 1, out: "" };
  }
}

async function launchctl(...args: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out: out + err };
}

async function security(command: string): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["security", "-i"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(command + "\nquit\n");
  await proc.stdin.end();
  const out = await new Response(proc.stdout).text();
  return { code: await proc.exited, out };
}

export function parseLsofOwner(out: string): string | null {
  const pid = out.match(/^p(\d+)$/m)?.[1];
  const cmd = out.match(/^c(.+)$/m)?.[1];
  return pid ? `${cmd ?? "process"} (pid ${pid})` : null;
}

export function parseLsofPorts(out: string): number[] {
  const ports = new Set<number>();
  for (const m of out.matchAll(/^n.*:(\d+)$/gm)) ports.add(Number(m[1]));
  return [...ports].sort((a, b) => a - b);
}

export function parsePsStats(out: string): Map<number, ProcUsage> {
  const next = new Map<number, ProcUsage>();
  for (const line of out.split("\n")) {
    const [pgid, cpu, rss] = line.trim().split(/\s+/);
    if (!rss) continue;
    const key = Number(pgid);
    const entry = next.get(key) ?? { cpu: 0, mem: 0 };
    entry.cpu += Number(cpu!.replace(",", ".")) || 0;
    entry.mem += (Number(rss) || 0) / 1024;
    next.set(key, entry);
  }
  return next;
}

function buildPlist(opts: {
  label: string;
  homeDir: string;
  execArgs: string[];
  workDir: string;
  passthroughEnv: Record<string, string>;
}): string {
  const log = join(opts.homeDir, "daemon.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(opts.label)}</string>
  <key>ProgramArguments</key>
  <array>
${opts.execArgs.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(opts.workDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(opts.passthroughEnv)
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

export const darwinPlatform: PlatformAdapter = {
  id: "darwin",
  delimiter: ":",
  dockerOwnerPattern: /docker|vpnkit|orbstack/i,

  isCompiled: (metaDir) => metaDir.startsWith("/$bunfs"),
  appHome: () => join(homedir(), "Library/Application Support/Palka"),
  legacyHome: () => join(homedir(), ".localapp-manager"),
  installDir: () => "/Applications/Palka.app",
  binDir: (homeDir) => join(homeDir, "bin"),
  cloudflaredBinName: () => "cloudflared",
  cloudflaredAssetName: (arch) => `cloudflared-darwin-${arch === "arm64" ? "arm64" : "amd64"}.tgz`,
  osVersion: () => spawnSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).stdout.trim(),

  daemonBasePath() {
    const parts = (process.env.PATH ?? "").split(":").filter(Boolean);
    for (const dir of ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
      if (!parts.includes(dir)) parts.push(dir);
    }
    return parts.join(":");
  },

  extraCloudflaredDirs: () => ["/opt/homebrew/bin", "/usr/local/bin"],

  dockerBins: () => [
    "docker",
    "/usr/local/bin/docker",
    "/opt/homebrew/bin/docker",
    "/Applications/Docker.app/Contents/Resources/bin/docker",
    `${process.env.HOME}/.orbstack/bin/docker`,
  ],

  defaultShell: () => process.env.SHELL || "/bin/zsh",
  shellArgs: (command, hasUserPath) => [hasUserPath ? "-c" : "-lc", command],

  readUserShellPath(basePath) {
    const sh = process.env.SHELL || "/bin/zsh";
    return new Promise((resolve, reject) => {
      const child = spawn(sh, ["-ilc", `printf '\\n${MARK}%s\\n' "$PATH"`], {
        cwd: process.env.HOME,
        env: {
          HOME: process.env.HOME ?? "",
          USER: process.env.USER ?? "",
          LOGNAME: process.env.USER ?? "",
          SHELL: sh,
          TERM: "dumb",
          PATH: basePath,
          LANG: process.env.LANG ?? "en_US.UTF-8",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.length > 1_000_000) out = out.slice(-100_000);
      });
      child.stderr.resume();
      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {}
        reject(new Error(`${sh} did not answer within ${SHELL_TIMEOUT_MS / 1000} s`));
      }, SHELL_TIMEOUT_MS);
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        const line = out
          .split(/\r?\n/)
          .reverse()
          .find((l) => l.startsWith(MARK));
        const path = line?.slice(MARK.length).trim();
        if (path) resolve({ path, shell: sh });
        else reject(new Error(`${sh} exited (${code}) without printing PATH`));
      });
    });
  },

  async portOwner(port) {
    const { out } = await runText(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"]);
    return parseLsofOwner(out);
  },

  async groupListenPorts(rootPid) {
    const { out } = await runText(["lsof", "-nP", "-a", "-g", String(rootPid), "-iTCP", "-sTCP:LISTEN", "-Fn"]);
    return parseLsofPorts(out);
  },

  spawnShell(command, opts: SpawnOptions): ChildProcess {
    const sh = process.env.SHELL || "/bin/sh";
    return spawn(sh, [opts.useLoginShell ? "-lc" : "-c", command], {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  },

  async killTree(pid, graceMs) {
    const signal = (sig: NodeJS.Signals) => {
      try {
        process.kill(-pid, sig);
      } catch {}
    };
    signal("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal("SIGKILL");
        resolve();
      }, graceMs);
      const poll = setInterval(() => {
        try {
          process.kill(-pid, 0);
        } catch {
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        }
      }, 100);
    });
  },

  killTreeSync(pid) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {}
  },

  async sampleStats() {
    const { out } = await runText(["ps", "-axo", "pgid=,%cpu=,rss="]);
    return parsePsStats(out);
  },

  installCloudflaredBinary(data, destPath, assetName) {
    const dir = join(destPath, "..");
    mkdirSync(dir, { recursive: true });
    const tmp = mkdtempSync(join(dir, ".cloudflared-"));
    try {
      const tgz = join(tmp, assetName);
      writeFileSync(tgz, data);
      const untar = spawnSync("tar", ["-xzf", tgz, "-C", tmp], { encoding: "utf8" });
      if (untar.status !== 0) throw new Error((untar.stderr || "").trim() || "tar failed");
      const binary = readdirSync(tmp).find((f) => f === "cloudflared");
      if (!binary) throw new Error("no cloudflared in the archive");
      const binPath = join(tmp, binary);
      chmodSync(binPath, 0o755);
      const check = spawnSync(binPath, ["--version"], { encoding: "utf8", timeout: 15_000 });
      if (check.status !== 0) throw new Error((check.stderr || check.stdout || "").trim() || "version check failed");
      renameSync(binPath, destPath);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },

  secrets: {
    async set(service, name, value) {
      const { code } = await security(`add-generic-password -U -s ${quote(service)} -a ${quote(name)} -w ${quote(value)}`);
      if (code !== 0) throw new Error("security add-generic-password failed");
    },
    async get(service, name) {
      const proc = Bun.spawn(["security", "find-generic-password", "-s", service, "-a", name, "-w"], {
        stdout: "pipe",
        stderr: "ignore",
      });
      const out = await new Response(proc.stdout).text();
      return (await proc.exited) === 0 ? out.replace(/\n$/, "") : null;
    },
    async remove(service, name) {
      await security(`delete-generic-password -s ${quote(service)} -a ${quote(name)}`);
    },
    purgeService(service) {
      let removed = 0;
      while (removed < 500 && spawnSync("security", ["delete-generic-password", "-s", service]).status === 0) removed++;
      return removed;
    },
  },

  autostart: {
    isInstalled: (label) => existsSync(plistPath(label)),
    async isLoaded(label) {
      return (await launchctl("print", `${launchDomain()}/${label}`)).code === 0;
    },
    async status(_homeDir, label): Promise<AutostartInfo> {
      const { code, out } = await launchctl("print", `${launchDomain()}/${label}`);
      const pid = code === 0 ? out.match(/^\s*pid = (\d+)/m) : null;
      return {
        enabled: existsSync(plistPath(label)),
        managed: (pid ? Number(pid[1]) : null) === process.pid,
      };
    },
    async setEnabled(enabled, opts) {
      const file = plistPath(opts.daemonLabel);
      if (enabled) {
        mkdirSync(opts.homeDir, { recursive: true });
        mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
        writeFileSync(
          file,
          buildPlist({
            label: opts.daemonLabel,
            homeDir: opts.homeDir,
            execArgs: opts.execArgs,
            workDir: opts.workDir,
            passthroughEnv: opts.passthroughEnv,
          }),
        );
      } else {
        rmSync(file, { force: true });
      }
      return this.status(opts.homeDir, opts.daemonLabel);
    },
    async installDaemon(opts) {
      const file = plistPath(opts.daemonLabel);
      mkdirSync(opts.homeDir, { recursive: true });
      mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
      writeFileSync(
        file,
        buildPlist({
          label: opts.daemonLabel,
          homeDir: opts.homeDir,
          execArgs: opts.execArgs,
          workDir: opts.workDir,
          passthroughEnv: opts.passthroughEnv,
        }),
      );
      await launchctl("bootout", `${launchDomain()}/${opts.daemonLabel}`);
      for (let attempt = 0; attempt < 10; attempt++) {
        if (attempt > 0) await Bun.sleep(500);
        if ((await launchctl("bootstrap", launchDomain(), file)).code === 0) return { ok: true };
      }
      return { ok: false, error: `launchctl could not load ${file}` };
    },
    async uninstallDaemon(opts) {
      await launchctl("bootout", `${launchDomain()}/${opts.daemonLabel}`);
      rmSync(plistPath(opts.daemonLabel), { force: true });
    },
  },

  desktop: {
    async pickFolder(promptText) {
      const clean = promptText.replace(/["\\]/g, "");
      const { code, out } = await runText(["osascript", "-e", `POSIX path of (choose folder with prompt "${clean}")`], 60_000);
      return code === 0 ? out.trim().replace(/\/+$/, "") : null;
    },
    async openUrl(url) {
      return (await runText(["open", url])).code;
    },
    async openFolder(path) {
      return (await runText(["open", path])).code;
    },
    async openTerminal(path) {
      return (await runText(["open", "-a", "Terminal", path])).code;
    },
    async openEditor(path, editors) {
      for (const editor of editors) {
        if ((await runText(["open", "-a", editor, path])).code === 0) return true;
      }
      return false;
    },
    async openTextFile(file) {
      return (await runText(["open", "-t", file])).code;
    },
    accountName() {
      try {
        const out = spawnSync("id", ["-F"], { encoding: "utf8" }).stdout.trim();
        return out.split(/\s+/)[0] || null;
      } catch {
        return null;
      }
    },
  },
};
