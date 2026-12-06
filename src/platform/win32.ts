import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, release, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AutostartInfo, PlatformAdapter, ProcUsage, SpawnOptions } from "./types";

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE = "Palka";

/** Pure helper: extracts the port from an IPv4/IPv6 endpoint string like "127.0.0.1:4100" or "[::1]:4100". */
export function parseEndpointPort(endpoint: string): number | null {
  const m = endpoint.match(/:(\d+)$/);
  if (!m) return null;
  const port = Number(m[1]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/**
 * Pure helper: parses `netstat -ano -p TCP` listening sockets into `{ port, pid }[]`.
 * Matches foreign addresses `0.0.0.0:0` or `[::]:0` (or state `LISTENING`) so it works
 * across any Windows display language.
 */
export function parseNetstatListeners(out: string): Array<{ port: number; pid: number }> {
  const results: Array<{ port: number; pid: number }> = [];
  for (const raw of out.split(/\r?\n/)) {
    const cols = raw.trim().split(/\s+/);
    if (cols.length < 5) continue;
    if (!/^TCP$/i.test(cols[0]!)) continue;
    const local = cols[1]!;
    const foreign = cols[2]!;
    const state = cols[3]!;
    const pid = Number(cols[4]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const isListen = foreign === "0.0.0.0:0" || foreign === "[::]:0" || /^LISTENING$/i.test(state);
    if (!isListen) continue;
    const port = parseEndpointPort(local);
    if (port !== null) results.push({ port, pid });
  }
  return results;
}

/** Pure helper: extracts the image name from `tasklist /FI "PID eq N" /FO CSV /NH`. */
export function parseTasklistCsvName(out: string): string | null {
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('"')) continue;
    const m = trimmed.match(/^"([^"]+)"\s*,\s*"(\d+)"/);
    if (m) return m[1]!;
  }
  return null;
}

export interface WinProcSample {
  ProcessId: number;
  ParentProcessId: number;
  WorkingSetSize: number;
  KernelModeTime: number | string;
  UserModeTime: number | string;
}

/** Pure helper: expands `%VAR%` placeholders using the supplied env dictionary (case-insensitive on Windows). */
export function expandEnvVars(input: string, env: Record<string, string | undefined>): string {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) lower.set(k.toLowerCase(), v);
  }
  return input.replace(/%([^%]+)%/g, (whole, name: string) => lower.get(name.toLowerCase()) ?? whole);
}

/** Pure helper: collects a root PID and all live descendants in the process snapshot. */
export function collectDescendantPids(procs: Array<{ ProcessId: number; ParentProcessId: number }>, rootPid: number): Set<number> {
  const children = new Map<number, number[]>();
  const alive = new Set<number>();
  for (const p of procs) {
    alive.add(p.ProcessId);
    const list = children.get(p.ParentProcessId) ?? [];
    list.push(p.ProcessId);
    children.set(p.ParentProcessId, list);
  }
  const tree = new Set<number>();
  if (!alive.has(rootPid)) return tree;
  const queue = [rootPid];
  while (queue.length) {
    const cur = queue.shift()!;
    if (tree.has(cur)) continue;
    tree.add(cur);
    for (const child of children.get(cur) ?? []) {
      if (!tree.has(child)) queue.push(child);
    }
  }
  return tree;
}

/**
 * Pure helper: computes per-app `{ cpu, mem }` summed across each root PID's process tree.
 * KernelModeTime + UserModeTime are 100-nanosecond ticks (`10_000` ticks = 1 ms).
 */
export function computeWinTreeStats(
  procs: WinProcSample[],
  rootPids: number[],
  prevCpuTicks: Map<number, number>,
  elapsedMs: number,
): { usage: Map<number, ProcUsage>; nextCpuTicks: Map<number, number> } {
  const byPid = new Map<number, WinProcSample>();
  const nextCpuTicks = new Map<number, number>();
  for (const p of procs) {
    byPid.set(p.ProcessId, p);
    const ticks = (Number(p.KernelModeTime) || 0) + (Number(p.UserModeTime) || 0);
    nextCpuTicks.set(p.ProcessId, ticks);
  }

  const usage = new Map<number, ProcUsage>();
  for (const root of rootPids) {
    const pids = collectDescendantPids(procs, root);
    if (pids.size === 0) continue;
    let memBytes = 0;
    let deltaTicks = 0;
    for (const pid of pids) {
      const sample = byPid.get(pid);
      if (!sample) continue;
      memBytes += Number(sample.WorkingSetSize) || 0;
      const cur = nextCpuTicks.get(pid) ?? 0;
      const prev = prevCpuTicks.get(pid);
      if (prev !== undefined && cur >= prev) deltaTicks += cur - prev;
    }
    const cpu = elapsedMs > 0 ? (deltaTicks / (elapsedMs * 10_000)) * 100 : 0;
    usage.set(root, { cpu, mem: memBytes / (1024 * 1024) });
  }
  return { usage, nextCpuTicks };
}

/** Pure helper: parses `reg query` output for a registry value (`REG_SZ` or `REG_EXPAND_SZ`). */
export function parseRegQueryValue(out: string, valueName: string): string | null {
  const re = new RegExp(`^\\s*${valueName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+REG_(?:EXPAND_)?SZ\\s+(.*)$`, "im");
  const m = out.match(re);
  return m ? m[1]!.trim() : null;
}

// ── Optional Win32 Job Object tracking (via bun:ffi kernel32.dll) ──

const jobHandles = new Map<number, number>();

interface Kernel32Api {
  CreateJobObjectW: (sa: number, name: number) => number;
  SetInformationJobObject: (job: number, infoClass: number, info: Uint8Array, len: number) => number;
  OpenProcess: (access: number, inherit: number, pid: number) => number;
  AssignProcessToJobObject: (job: number, proc: number) => number;
  TerminateJobObject: (job: number, exitCode: number) => number;
  CloseHandle: (handle: number) => number;
}

let k32: Kernel32Api | null | undefined;

function loadKernel32(): Kernel32Api | null {
  if (k32 !== undefined) return k32;
  if (process.platform !== "win32") return (k32 = null);
  try {
    // Dynamic import / require so macOS tests never attempt to load kernel32.dll
    const ffi = require("bun:ffi");
    const lib = ffi.dlopen("kernel32.dll", {
      CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
      SetInformationJobObject: { args: ["ptr", "i32", "ptr", "u32"], returns: "i32" },
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
      AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
      TerminateJobObject: { args: ["ptr", "u32"], returns: "i32" },
      CloseHandle: { args: ["ptr"], returns: "i32" },
    });
    k32 = lib.symbols as Kernel32Api;
  } catch {
    k32 = null;
  }
  return k32;
}

function attachJobObject(pid: number) {
  const api = loadKernel32();
  if (!api || !pid) return;
  try {
    const job = api.CreateJobObjectW(0, 0);
    if (!job) return;
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on x64; LimitFlags is at offset 16.
    // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000) | JOB_OBJECT_LIMIT_BREAKAWAY_OK (0x0800)
    const info = new Uint8Array(144);
    new DataView(info.buffer).setUint32(16, 0x2000 | 0x0800, true);
    api.SetInformationJobObject(job, 9, info, info.byteLength);
    // PROCESS_SET_QUOTA (0x0100) | PROCESS_TERMINATE (0x0001)
    const proc = api.OpenProcess(0x0101, 0, pid);
    if (!proc) {
      api.CloseHandle(job);
      return;
    }
    const ok = api.AssignProcessToJobObject(job, proc);
    api.CloseHandle(proc);
    if (ok) jobHandles.set(pid, job);
    else api.CloseHandle(job);
  } catch {
    // Fallback to taskkill /T /F works without Job Objects
  }
}

function terminateJobSync(pid: number) {
  const job = jobHandles.get(pid);
  if (!job) return;
  jobHandles.delete(pid);
  const api = loadKernel32();
  if (!api) return;
  try {
    api.TerminateJobObject(job, 1);
    api.CloseHandle(job);
  } catch {}
}

// ── Command helpers ──

async function runText(cmd: string[], timeoutMs = 4000): Promise<{ code: number; out: string }> {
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

function runPs(script: string, timeoutMs = 5000): Promise<{ code: number; out: string }> {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return runText(["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], timeoutMs);
}

function runPsSta(script: string, timeoutMs = 60_000): Promise<{ code: number; out: string }> {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return runText(["powershell.exe", "-NoProfile", "-STA", "-EncodedCommand", encoded], timeoutMs);
}

let prevCpuTicks = new Map<number, number>();
let prevSampleAt = 0;

function trayExePath(): string | null {
  const sibling = join(dirname(process.execPath), "Palka.exe");
  if (existsSync(sibling)) return sibling;
  const installed = join(win32Platform.installDir(), "Palka.exe");
  return existsSync(installed) ? installed : null;
}

const DPAPI_FILE = () => join(win32Platform.appHome(), "secrets.dpapi.json");

function dpapiReadAll(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(DPAPI_FILE(), "utf8"));
  } catch {
    return {};
  }
}

function dpapiWriteAll(map: Record<string, string>) {
  const file = DPAPI_FILE();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file + ".tmp", JSON.stringify(map, null, 2));
  renameSync(file + ".tmp", file);
}

function resolveEditorExecutable(editorName: string): string | null {
  const localApp = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  const progFiles = process.env.ProgramFiles ?? "C:\\Program Files";
  const candidates: Record<string, { cmds: string[]; paths: string[] }> = {
    "Visual Studio Code": {
      cmds: ["code.cmd", "code.exe", "code"],
      paths: [join(localApp, "Programs", "Microsoft VS Code", "bin", "code.cmd"), join(progFiles, "Microsoft VS Code", "bin", "code.cmd")],
    },
    Cursor: {
      cmds: ["cursor.cmd", "cursor.exe", "cursor"],
      paths: [join(localApp, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"), join(localApp, "Programs", "Cursor", "Cursor.exe")],
    },
    Zed: {
      cmds: ["zed.exe", "zed"],
      paths: [join(localApp, "Programs", "Zed", "Zed.exe")],
    },
    Windsurf: {
      cmds: ["windsurf.cmd", "windsurf.exe", "windsurf"],
      paths: [join(localApp, "Programs", "Windsurf", "bin", "windsurf.cmd")],
    },
  };
  const spec = candidates[editorName];
  if (!spec) return Bun.which(editorName);
  for (const cmd of spec.cmds) {
    const found = Bun.which(cmd);
    if (found) return found;
  }
  for (const p of spec.paths) {
    if (existsSync(p)) return p;
  }
  return null;
}

export const win32Platform: PlatformAdapter = {
  id: "win32",
  delimiter: ";",
  dockerOwnerPattern: /docker|vpnkit|orbstack|com\.docker\.backend|wslrelay/i,

  isCompiled: (metaDir) => metaDir.startsWith("/$bunfs") || /^[A-Za-z]:[/\\]~BUN([/\\]|$)/i.test(metaDir),
  appHome: () => join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Palka"),
  legacyHome: () => join(homedir(), ".localapp-manager"),
  installDir: () => process.env.PALKA_INSTALL_DIR || join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Programs", "Palka"),
  binDir: (homeDir) => join(homeDir, "bin"),
  cloudflaredBinName: () => "cloudflared.exe",
  cloudflaredAssetName: (arch) => `cloudflared-windows-${arch === "ia32" ? "386" : "amd64"}.exe`,
  osVersion: () => release(),

  daemonBasePath() {
    const localApp = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    const prog = process.env.ProgramFiles || "C:\\Program Files";
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const parts = (process.env.PATH ?? "").split(";").filter(Boolean);
    const defaults = [
      join(prog, "nodejs"),
      join(localApp, "Programs"),
      join(homedir(), ".bun", "bin"),
      join(appData, "npm"),
      join(localApp, "pnpm"),
      join(prog, "cloudflared"),
      join(sysRoot, "System32"),
      sysRoot,
      join(sysRoot, "System32", "WindowsPowerShell", "v1.0"),
    ];
    for (const dir of defaults) {
      if (!parts.some((p) => p.toLowerCase() === dir.toLowerCase())) parts.push(dir);
    }
    return parts.join(";");
  },

  extraCloudflaredDirs() {
    const prog = process.env.ProgramFiles || "C:\\Program Files";
    const prog86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    return [join(prog, "cloudflared"), join(prog86, "cloudflared")];
  },

  dockerBins: () => ["docker", join(process.env.ProgramFiles || "C:\\Program Files", "Docker", "Docker", "resources", "bin", "docker.exe")],
  defaultShell: () => process.env.ComSpec || "cmd.exe",
  shellArgs: (command) => ["/d", "/s", "/c", command],

  async readUserShellPath(basePath) {
    const [machine, user] = await Promise.all([
      runText(["reg", "query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "/v", "Path"]),
      runText(["reg", "query", "HKCU\\Environment", "/v", "Path"]),
    ]);
    const machineVal = parseRegQueryValue(machine.out, "Path") ?? "";
    const userVal = parseRegQueryValue(user.out, "Path") ?? "";
    const combined = [userVal, machineVal, basePath]
      .filter(Boolean)
      .map((s) => expandEnvVars(s, process.env))
      .join(";");
    const seen = new Set<string>();
    const dirs: string[] = [];
    for (const d of combined.split(";").map((x) => x.trim()).filter(Boolean)) {
      const key = d.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      dirs.push(d);
    }
    if (!dirs.length) throw new Error("Could not read PATH from Windows Registry");
    return { path: dirs.join(";"), shell: "Windows Registry" };
  },

  async portOwner(port) {
    const { out } = await runText(["netstat", "-ano", "-p", "TCP"]);
    const hit = parseNetstatListeners(out).find((e) => e.port === port);
    let pid = hit?.pid;
    if (!pid) {
      const ps = await runPs(`(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`);
      const n = Number(ps.out.trim());
      if (Number.isInteger(n) && n > 0) pid = n;
    }
    if (!pid) return null;
    const tl = await runText(["tasklist", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
    const name = parseTasklistCsvName(tl.out);
    return `${name ?? "process"} (pid ${pid})`;
  },

  async groupListenPorts(rootPid) {
    const [net, ps] = await Promise.all([
      runText(["netstat", "-ano", "-p", "TCP"]),
      runPs("Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress"),
    ]);
    let procs: Array<{ ProcessId: number; ParentProcessId: number }> = [];
    try {
      const parsed = JSON.parse(ps.out || "[]");
      procs = Array.isArray(parsed) ? parsed : [parsed];
    } catch {}
    const tree = procs.length ? collectDescendantPids(procs, rootPid) : new Set([rootPid]);
    const ports = new Set<number>();
    for (const entry of parseNetstatListeners(net.out)) {
      if (tree.has(entry.pid)) ports.add(entry.port);
    }
    return [...ports].sort((a, b) => a - b);
  },

  spawnShell(command, opts: SpawnOptions): ChildProcess {
    const comspec = process.env.ComSpec || "cmd.exe";
    const child = spawn(comspec, ["/d", "/s", "/c", command], {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.pid) attachJobObject(child.pid);
    return child;
  },

  async killTree(pid, _graceMs) {
    terminateJobSync(pid);
    await runText(["taskkill", "/PID", String(pid), "/T", "/F"], 5000);
  },

  killTreeSync(pid) {
    terminateJobSync(pid);
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } catch {}
  },

  async sampleStats(rootPids) {
    if (!rootPids.length) return new Map();
    const { out } = await runPs(
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime | ConvertTo-Json -Compress",
      6000,
    );
    if (!out.trim()) return new Map();
    let procs: WinProcSample[] = [];
    try {
      const parsed = JSON.parse(out);
      procs = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return new Map();
    }
    const now = Date.now();
    const elapsed = prevSampleAt ? now - prevSampleAt : 0;
    const { usage, nextCpuTicks } = computeWinTreeStats(procs, rootPids, prevCpuTicks, elapsed);
    prevCpuTicks = nextCpuTicks;
    prevSampleAt = now;
    return usage;
  },

  installCloudflaredBinary(data, destPath) {
    const dir = dirname(destPath);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.cloudflared-${process.pid}.exe`);
    writeFileSync(tmp, data);
    try {
      const check = spawnSync(tmp, ["--version"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
      if (check.status !== 0) throw new Error((check.stderr || check.stdout || "").trim() || "cloudflared check failed");
      renameSync(tmp, destPath);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  },

  secrets: {
    async set(service, name, value) {
      const payload = Buffer.from(value, "utf8").toString("base64");
      const ps = `
Add-Type -AssemblyName System.Security
$raw = [Convert]::FromBase64String('${payload}')
$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($enc)
`;
      const res = await runPs(ps);
      if (res.code !== 0 || !res.out.trim()) throw new Error("Failed to encrypt secret via DPAPI");
      const all = dpapiReadAll();
      all[`${service}:${name}`] = res.out.trim();
      dpapiWriteAll(all);
    },
    async get(service, name) {
      const all = dpapiReadAll();
      const encB64 = all[`${service}:${name}`];
      if (!encB64) return null;
      const ps = `
Add-Type -AssemblyName System.Security
$enc = [Convert]::FromBase64String('${encB64}')
$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[System.Text.Encoding]::UTF8.GetString($raw)
`;
      const res = await runPs(ps);
      return res.code === 0 ? res.out.replace(/\r?\n$/, "") : null;
    },
    async remove(service, name) {
      const all = dpapiReadAll();
      if (`${service}:${name}` in all) {
        delete all[`${service}:${name}`];
        dpapiWriteAll(all);
      }
    },
    purgeService(service) {
      const all = dpapiReadAll();
      const prefix = `${service}:`;
      let n = 0;
      for (const k of Object.keys(all)) {
        if (k.startsWith(prefix)) {
          delete all[k];
          n++;
        }
      }
      if (n) dpapiWriteAll(all);
      return n;
    },
  },

  autostart: {
    isInstalled(_label) {
      const res = spawnSync("reg", ["query", RUN_KEY, "/v", RUN_VALUE], { windowsHide: true, encoding: "utf8" });
      return res.status === 0;
    },
    async isLoaded() {
      return process.env.PALKA_MANAGED === "1";
    },
    async status(_homeDir, label): Promise<AutostartInfo> {
      return {
        enabled: this.isInstalled(label),
        managed: process.env.PALKA_MANAGED === "1",
      };
    },
    async setEnabled(enabled, opts) {
      if (enabled) {
        const tray = trayExePath();
        let commandLine: string;
        if (tray) {
          commandLine = `"${tray}" --tray`;
        } else {
          // Hidden VBScript launcher avoids flashing a console window at Windows logon.
          mkdirSync(opts.homeDir, { recursive: true });
          const vbs = join(opts.homeDir, "launch-daemon.vbs");
          const cmd = opts.execArgs.map((a) => `""${a.replace(/"/g, '""')}""`).join(" ");
          writeFileSync(vbs, `Set sh = CreateObject("WScript.Shell")\r\nsh.Run "${cmd}", 0, False\r\n`, "utf8");
          commandLine = `wscript.exe "${vbs}"`;
        }
        spawnSync("reg", ["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", commandLine, "/f"], { windowsHide: true });
      } else {
        spawnSync("reg", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"], { windowsHide: true });
      }
      return this.status(opts.homeDir, opts.daemonLabel);
    },
    async installDaemon(opts) {
      await this.setEnabled(true, opts);
      // Start daemon hidden right away if not already answering
      try {
        const tray = trayExePath();
        if (tray) {
          const child = spawn(tray, ["--tray"], { detached: true, stdio: "ignore", windowsHide: true });
          child.unref();
        } else {
          const child = spawn(opts.execArgs[0]!, opts.execArgs.slice(1), {
            cwd: opts.workDir,
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            env: { ...process.env, ...opts.passthroughEnv, PALKA_MANAGED: "1" },
          });
          child.unref();
        }
        return { ok: true };
      } catch (err: any) {
        return { ok: false, error: err?.message ?? String(err) };
      }
    },
    async uninstallDaemon() {
      spawnSync("reg", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"], { windowsHide: true });
    },
  },

  desktop: {
    async pickFolder(promptText) {
      const safePrompt = promptText.replace(/'/g, "''");
      const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '${safePrompt}'
$dlg.UseDescriptionForTitle = $true
$dlg.ShowNewFolderButton = $true
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write($dlg.SelectedPath)
}
`;
      const { code, out } = await runPsSta(script, 120_000);
      const trimmed = out.trim();
      return code === 0 && trimmed ? trimmed : null;
    },
    async openUrl(url) {
      return (await runText(["cmd.exe", "/d", "/c", "start", "", url])).code;
    },
    async openFolder(path) {
      // explorer.exe often exits with status 1 even when opening succeeds.
      await runText(["explorer.exe", path]);
      return 0;
    },
    async openTerminal(path) {
      if (Bun.which("wt.exe")) {
        const res = await runText(["wt.exe", "-d", path]);
        if (res.code === 0) return 0;
      }
      return (await runText(["cmd.exe", "/d", "/c", "start", "", "/D", path, "cmd.exe"])).code;
    },
    async openEditor(path, editors) {
      for (const name of editors) {
        const exe = resolveEditorExecutable(name);
        if (!exe) continue;
        try {
          const isCmd = /\.(cmd|bat)$/i.test(exe);
          const child = isCmd
            ? spawn("cmd.exe", ["/d", "/c", exe, path], { detached: true, stdio: "ignore", windowsHide: true })
            : spawn(exe, [path], { detached: true, stdio: "ignore" });
          child.unref();
          return true;
        } catch {}
      }
      return false;
    },
    async openTextFile(file) {
      try {
        const child = spawn("notepad.exe", [file], { detached: true, stdio: "ignore" });
        child.unref();
        return 0;
      } catch {
        return 1;
      }
    },
    accountName() {
      const raw = process.env.USERNAME || userInfo().username || "";
      return raw.split(/\s+/)[0] || null;
    },
  },
};
