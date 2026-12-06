import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME_DIR } from "./registry";
import { deleteSecret, getSecret, setSecret } from "./secrets";
import { E } from "../shared/messages";

export type Protocol = "sftp" | "ftps" | "ftp";

/** A saved hosting account, shared by every app that deploys to it. */
export interface ServerProfile {
  id: string;
  /** "Niagahoster", "VPS" */
  name: string;
  protocol: Protocol;
  host: string;
  port: number;
  user: string;
  auth: "password" | "key";
  /** For key auth; empty = ssh-agent. */
  keyPath?: string;
  /** SFTP host key, "SHA256:…", pinned on first save. */
  fingerprint?: string;
  /** FTPS: accept a certificate that does not validate (shared hosting). */
  trustCert?: boolean;
  createdAt: string;
}

const FILE = join(HOME_DIR, "servers.json");
let servers: ServerProfile[] = load();

function load(): ServerProfile[] {
  try {
    const data = JSON.parse(readFileSync(FILE, "utf8"));
    return Array.isArray(data.servers) ? data.servers : [];
  } catch (err: any) {
    if (err?.code === "ENOENT") return [];
    throw E("file.read", { file: FILE, error: String(err.message) });
  }
}

function save() {
  mkdirSync(HOME_DIR, { recursive: true });
  const tmp = FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify({ servers }, null, 2), { mode: 0o600 });
  renameSync(tmp, FILE);
}

const secretName = (id: string) => `server:${id}`;

export const listServers = () => servers;
export const getServer = (id: string) => servers.find((s) => s.id === id);

export const defaultPort = (p: Protocol) => (p === "sftp" ? 22 : 21);

/** Validates user input into a profile (without id/createdAt). */
export function parseServer(data: Record<string, any>, base?: ServerProfile): Omit<ServerProfile, "id" | "createdAt"> {
  const protocol: Protocol = ["sftp", "ftps", "ftp"].includes(data.protocol) ? data.protocol : (base?.protocol ?? "sftp");
  const host = String(data.host ?? base?.host ?? "").trim();
  if (!host || /[\s/]/.test(host)) throw E("server.host");
  const user = String(data.user ?? base?.user ?? "").trim();
  if (!user) throw E("server.user");
  const port = Number(data.port ?? base?.port ?? defaultPort(protocol));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw E("server.port");
  const auth = protocol === "sftp" && (data.auth ?? base?.auth) === "key" ? "key" : "password";
  return {
    name: String(data.name ?? base?.name ?? "").trim() || host,
    protocol,
    host,
    port,
    user,
    auth,
    keyPath: auth === "key" ? String(data.keyPath ?? base?.keyPath ?? "").trim() || undefined : undefined,
    fingerprint: protocol === "sftp" ? (data.fingerprint ?? base?.fingerprint) || undefined : undefined,
    trustCert: protocol === "ftps" ? Boolean(data.trustCert ?? base?.trustCert) : undefined,
  };
}

export async function addServer(profile: Omit<ServerProfile, "id" | "createdAt">, password?: string) {
  const base = profile.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "server";
  let id = base;
  for (let n = 2; servers.some((s) => s.id === id); n++) id = `${base}-${n}`;
  const server: ServerProfile = { ...profile, id, createdAt: new Date().toISOString() };
  if (password) await setSecret(secretName(id), password);
  servers = [...servers, server];
  save();
  return server;
}

export async function updateServer(id: string, profile: Omit<ServerProfile, "id" | "createdAt">, password?: string) {
  const current = getServer(id);
  if (!current) throw E("server.notFound");
  const next: ServerProfile = { ...profile, id, createdAt: current.createdAt };
  // A different host or user means the pinned key belongs to someone else.
  if (current.host !== next.host || current.port !== next.port) next.fingerprint = profile.fingerprint;
  if (password) await setSecret(secretName(id), password);
  servers = servers.map((s) => (s.id === id ? next : s));
  save();
  return next;
}

export async function removeServer(id: string) {
  servers = servers.filter((s) => s.id !== id);
  save();
  await deleteSecret(secretName(id)).catch(() => {});
}

export async function setFingerprint(id: string, fingerprint: string) {
  servers = servers.map((s) => (s.id === id ? { ...s, fingerprint } : s));
  save();
}

export const serverPassword = (id: string) => getSecret(secretName(id));

/** What the API returns: never the password, only whether one is stored. */
export async function serverView(s: ServerProfile) {
  return { ...s, hasPassword: s.auth === "password" ? Boolean(await serverPassword(s.id)) : false };
}
