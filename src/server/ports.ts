import { connect } from "node:net";
import { platform } from "../platform";
import type { AppConfig } from "./registry";
import { E, M } from "../shared/messages";
import type { Param } from "../shared/i18n";

export const PORT_MIN = 4100;
export const PORT_MAX = 4999;

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(400, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Dev servers bind to either IPv4 or IPv6 loopback, so both are checked. */
export async function isListening(port: number): Promise<boolean> {
  const [v4, v6] = await Promise.all([canConnect("127.0.0.1", port), canConnect("::1", port)]);
  return v4 || v6;
}

/** Human-readable owner of a listening port, e.g. "node (pid 1234)". */
export function portOwner(port: number): Promise<string | null> {
  return platform.portOwner(port);
}

async function run(cmd: string[], timeoutMs = 3000): Promise<string> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    return out;
  } catch {
    return "";
  }
}

/** Name of the Docker container publishing `port` on the host, if any. */
export async function dockerContainer(port: number): Promise<string | null> {
  for (const bin of platform.dockerBins()) {
    const out = await run([bin, "ps", "--format", "{{.Names}}\t{{.Ports}}"]);
    if (!out) continue;
    for (const line of out.split(/\r?\n/)) {
      const [name, ports = ""] = line.split("\t");
      if (name && new RegExp(`:${port}->`).test(ports)) return name;
    }
    return null;
  }
  return null;
}

/** Who holds `port`, worded for a person: a Docker container by name, else "cmd (pid N)". */
export async function describeOwner(port: number): Promise<Param> {
  const owner = await portOwner(port);
  if (!owner || platform.dockerOwnerPattern.test(owner)) {
    const name = await dockerContainer(port);
    if (name) return M("app.dockerOwner", { name });
  }
  return owner ?? M("app.otherProcess");
}

/** TCP ports a process group / process tree is listening on. */
export function groupListenPorts(rootPid: number): Promise<number[]> {
  return platform.groupListenPorts(rootPid);
}

export async function allocatePort(apps: AppConfig[]): Promise<number> {
  const taken = new Set(apps.map((a) => a.port));
  for (let port = PORT_MIN; port <= PORT_MAX; port++) {
    if (taken.has(port)) continue;
    if (await isListening(port)) continue;
    return port;
  }
  throw E("port.none", { min: PORT_MIN, max: PORT_MAX });
}

export function validatePort(port: unknown, apps: AppConfig[], selfId?: string): number {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw E("port.invalid");
  }
  const clash = apps.find((a) => a.port === port && a.id !== selfId);
  if (clash) throw E("port.taken", { port, name: clash.name });
  return port;
}
