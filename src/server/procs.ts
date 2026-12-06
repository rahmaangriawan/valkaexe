import { type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, posix, resolve, sep } from "node:path";
import { platform } from "../platform";
import { buildCommand } from "./detect";
import { describeOwner, groupListenPorts, isListening } from "./ports";
import type { AppConfig } from "./registry";
import { E, M } from "../shared/messages";
import { formatMsg, type Msg } from "../shared/i18n";
import { hasUserPath } from "./shellenv";
import { servable } from "./publicfiles";
import { staticNotFound } from "./notfound";

export type Status = "stopped" | "starting" | "running" | "crashed";

export interface LogLine {
  t: number;
  text: string;
}

interface Runtime {
  status: Status;
  pid?: number;
  child?: ChildProcess;
  staticServer?: ReturnType<typeof Bun.serve>;
  logs: LogLine[];
  listeners: Set<(line: LogLine) => void>;
  stopping: boolean;
  startedAt?: number;
  exitCode?: number;
  exited?: Promise<void>;
  /** Why the last run crashed, or why a running app can't be reached. */
  reason?: Msg;
}

const MAX_LOG_LINES = 2000;
const READY_TIMEOUT_MS = 90_000;
/** How long a starting app may stay silent on its port before its real ports are checked. */
const WRONG_PORT_AFTER_MS = 6_000;
const PH = "{port}";
const KILL_GRACE_MS = 5_000;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g;

const runtimes = new Map<string, Runtime>();

function runtime(id: string): Runtime {
  let rt = runtimes.get(id);
  if (!rt) {
    rt = { status: "stopped", logs: [], listeners: new Set(), stopping: false };
    runtimes.set(id, rt);
  }
  return rt;
}

function log(rt: Runtime, text: string) {
  const line = { t: Date.now(), text };
  rt.logs.push(line);
  if (rt.logs.length > MAX_LOG_LINES) rt.logs.splice(0, rt.logs.length - MAX_LOG_LINES);
  for (const fn of rt.listeners) fn(line);
}

export interface State {
  status: Status;
  pid?: number;
  /** Epoch ms of the last start; only while starting or running. */
  startedAt?: number;
  /** Exit code and last output line of a crashed run. */
  exitCode?: number;
  lastError?: string;
  /** Palka's own reading of what went wrong: a port clash on crash, or a wrong port while up. */
  reason?: Msg;
}

export function getStatus(id: string): State {
  const rt = runtimes.get(id);
  if (!rt) return { status: "stopped" };
  const active = rt.status === "running" || rt.status === "starting";
  const state: State = { status: rt.status, pid: rt.pid, startedAt: active ? rt.startedAt : undefined };
  if (rt.reason && (rt.status === "crashed" || rt.status === "starting")) state.reason = rt.reason;
  if (rt.status === "crashed") {
    state.exitCode = rt.exitCode;
    for (let i = rt.logs.length - 1; i >= 0; i--) {
      const text = rt.logs[i]!.text.trim();
      if (text && !text.startsWith("[manager]")) {
        state.lastError = text.slice(0, 200);
        break;
      }
    }
  }
  return state;
}

/** Adds a line to an app's log (used by deploy for build output and progress). */
export function appendLog(id: string, text: string) {
  log(runtime(id), text.replace(ANSI, ""));
}

export function runningPids(): number[] {
  const pids: number[] = [];
  for (const rt of runtimes.values()) {
    if ((rt.status === "running" || rt.status === "starting") && rt.pid) pids.push(rt.pid);
  }
  return pids;
}

export function getLogs(id: string): LogLine[] {
  return runtimes.get(id)?.logs ?? [];
}

export function subscribe(id: string, fn: (line: LogLine) => void): () => void {
  const rt = runtime(id);
  rt.listeners.add(fn);
  return () => rt.listeners.delete(fn);
}

export async function start(app: AppConfig): Promise<void> {
  const rt = runtime(app.id);
  if (rt.status === "running" || rt.status === "starting") return;

  if (await isListening(app.port)) {
    throw E("app.portBusy", { port: app.port, owner: await describeOwner(app.port) });
  }

  rt.stopping = false;
  rt.startedAt = Date.now();
  rt.exitCode = undefined;
  rt.reason = undefined;
  if (app.kind === "static") {
    rt.staticServer = serveStatic(app);
    rt.status = "running";
    log(rt, `[manager] Static server running at http://localhost:${app.port}`);
    return;
  }

  const command = buildCommand(app);
  log(rt, `[manager] $ ${command}`);
  const child = platform.spawnShell(command, {
    cwd: app.path,
    env: { ...process.env, PORT: String(app.port), FORCE_COLOR: "0", BROWSER: "none" },
    useLoginShell: !hasUserPath(),
  });
  rt.child = child;
  rt.pid = child.pid;
  rt.status = "starting";

  const pipe = (stream: NodeJS.ReadableStream | null) => {
    let rest = "";
    stream?.on("data", (chunk: Buffer) => {
      const parts = (rest + chunk.toString("utf8")).split(/\r?\n/);
      rest = parts.pop() ?? "";
      for (const part of parts) log(rt, part.replace(ANSI, ""));
    });
    stream?.on("end", () => rest && log(rt, rest.replace(ANSI, "")));
  };
  pipe(child.stdout);
  pipe(child.stderr);

  rt.exited = new Promise((resolve) => {
    child.once("error", (err) => log(rt, `[manager] Failed to start: ${err.message}`));
    child.once("close", (code, signal) => {
      if (rt.child !== child) return resolve();
      rt.status = rt.stopping || code === 0 ? "stopped" : "crashed";
      rt.exitCode = code ?? undefined;
      log(rt, `[manager] Process exited (${signal ?? `exit code ${code}`})`);
      rt.child = undefined;
      rt.pid = undefined;
      if (rt.status === "crashed") void explainCrash(app, rt);
      resolve();
    });
  });

  void waitUntilReady(app, rt, child);
}

const PORT_IN_USE = /EADDRINUSE|address already in use|is port \d+ in use|port \d+ is (already )?(in use|taken|being used)|already in use/i;

/** The port a crash log blames, from lines like "EADDRINUSE ... :::3001" or "Is port 3001 in use?". */
export function busyPortFromLog(lines: string[]): { inUse: boolean; port?: number } {
  const recent = lines.slice(-80);
  const hit = recent.findIndex((l) => PORT_IN_USE.test(l));
  if (hit < 0) return { inUse: false };
  // The port is usually on the matching line, sometimes on a neighbouring one (e.g. Bun's "port: 3001").
  for (const line of recent.slice(Math.max(0, hit - 3), hit + 8)) {
    const m =
      line.match(/\bport\b[\s:="']*(\d{2,5})\b/i) ??
      (PORT_IN_USE.test(line) ? line.match(/:(\d{2,5})\b(?!.*:\d{2,5}\b)/) : null);
    const port = m && Number(m[1]);
    if (port && port > 0 && port < 65536) return { inUse: true, port };
  }
  return { inUse: true };
}

/** A crash caused by a port clash gets a plain explanation naming the port and who holds it. */
async function explainCrash(app: AppConfig, rt: Runtime) {
  const startedAt = rt.startedAt;
  const lines = rt.logs.filter((l) => l.t >= (startedAt ?? 0)).map((l) => l.text);
  const { inUse, port } = busyPortFromLog(lines);
  if (!inUse) return;
  let reason: Msg;
  if (port === app.port) {
    reason = M("app.portBusy", { port, owner: await describeOwner(port) });
  } else if (port) {
    reason = M("app.crashPortBusy", { port, owner: await describeOwner(port), assigned: app.port, ph: PH });
  } else {
    reason = M("app.crashPortBusyUnknown", { assigned: app.port, ph: PH });
  }
  if (rt.startedAt !== startedAt || rt.status !== "crashed") return; // restarted meanwhile
  rt.reason = reason;
  log(rt, `[manager] ${formatMsg(reason, "en")}`);
}

async function waitUntilReady(app: AppConfig, rt: Runtime, child: ChildProcess) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  const checkAt = Date.now() + WRONG_PORT_AFTER_MS;
  let warned = "";
  while (rt.child === child && Date.now() < deadline) {
    if (await isListening(app.port)) {
      if (rt.child === child) {
        rt.status = "running";
        rt.reason = undefined;
      }
      return;
    }
    if (child.pid && Date.now() >= checkAt) {
      // Up on some other port? Say so now instead of after the full timeout.
      const ports = (await groupListenPorts(child.pid)).filter((p) => p !== app.port);
      const key = ports.join(",");
      if (rt.child === child && ports.length && key !== warned) {
        warned = key;
        rt.reason = M("app.wrongPort", { ports: ports.map((p) => `:${p}`).join(", "), assigned: app.port, ph: PH });
        log(rt, `[manager] ${formatMsg(rt.reason, "en")}`);
      }
    }
    await Bun.sleep(warned ? 2_000 : 400);
  }
  if (rt.child === child && rt.status === "starting" && !warned) {
    log(
      rt,
      `[manager] Process is alive but port ${app.port} isn't answering. The app may ignore this port — set a custom "Command" with {port}.`,
    );
  }
}

export async function stop(id: string): Promise<void> {
  const rt = runtimes.get(id);
  if (!rt) return;
  if (rt.staticServer) {
    await rt.staticServer.stop(true);
    rt.staticServer = undefined;
    rt.status = "stopped";
    log(rt, "[manager] Static server stopped");
    return;
  }
  const { child, pid, exited } = rt;
  if (!child || !pid) {
    rt.status = "stopped";
    return;
  }
  rt.stopping = true;
  await platform.killTree(pid, KILL_GRACE_MS);
  await exited;
}

export function forget(id: string) {
  runtimes.delete(id);
}

/** Synchronous best-effort cleanup for daemon shutdown. */
export function killAll() {
  for (const rt of runtimes.values()) {
    rt.stopping = true;
    if (rt.pid) platform.killTreeSync(rt.pid);
    void rt.staticServer?.stop(true);
  }
}

function serveStatic(app: AppConfig) {
  const root = app.path;
  return Bun.serve({
    port: app.port,
    hostname: "127.0.0.1",
    fetch(req) {
      let pathname: string;
      try {
        pathname = decodeURIComponent(new URL(req.url).pathname);
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      if (pathname.split(/[\\/]/).includes("..")) return new Response("Forbidden", { status: 403 });
      const rel = posix.normalize(pathname.replace(/\\/g, "/"));
      if (rel.split("/").includes("..")) return new Response("Forbidden", { status: 403 });
      const notFound = () => staticNotFound(req, app, pathname);
      const resolvedRoot = resolve(root);
      let path = rel.replace(/^\/+/, "");
      let file = join(resolvedRoot, path);
      if (file !== resolvedRoot && !file.startsWith(resolvedRoot + sep)) return new Response("Forbidden", { status: 403 });
      if (existsSync(file) && statSync(file).isDirectory()) {
        if (!servable(root, path, true)) return notFound();
        file = join(file, "index.html");
        path = path ? `${path.replace(/\/+$/, "")}/index.html` : "index.html";
      }
      if (!existsSync(file) && existsSync(file + ".html")) {
        file += ".html";
        path += ".html";
      }
      // .env, .git, keys and .palkaignore'd files answer like they are not there.
      if (!existsSync(file) || !servable(root, path, false)) return notFound();
      return new Response(Bun.file(file), { headers: { "Cache-Control": "no-store" } });
    },
  });
}
