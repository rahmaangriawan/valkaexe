import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { homedir } from "node:os";
import { posix } from "node:path";
import * as ftp from "basic-ftp";
import SftpClient from "ssh2-sftp-client";
import type { ServerProfile } from "./servers";
import { LamError } from "../shared/i18n";
import { E } from "../shared/messages";

export interface RemoteEntry {
  name: string;
  dir: boolean;
  size: number;
}

/** One small interface over SFTP, FTPS and FTP. Paths are absolute. */
export interface Remote {
  /** "SHA256:…" of the SFTP host key; undefined for FTP. */
  fingerprint?: string;
  home(): Promise<string>;
  list(dir: string): Promise<RemoteEntry[]>;
  ensureDir(dir: string): Promise<void>;
  put(local: string, remote: string): Promise<void>;
  remove(file: string): Promise<void>;
  /**
   * Removes `dir` only if it is empty: a plain RMD/rmdir, so the server itself refuses
   * a folder that still holds anything (files of someone else, .htaccess). False when
   * it stayed.
   */
  removeDirIfEmpty(dir: string): Promise<boolean>;
  close(): Promise<void>;
}

export class FingerprintMismatch extends LamError {
  constructor(public expected: string, public actual: string) {
    super("remote.fingerprint", { expected, actual });
  }
}

const TIMEOUT = 15_000;

/**
 * Opens a connection. `expect` is the pinned fingerprint: a different key
 * aborts the handshake before any password is sent.
 */
export async function connect(server: ServerProfile, password: string | null): Promise<Remote> {
  if (server.protocol === "sftp") return connectSftp(server, password);
  return connectFtp(server, password);
}

async function connectSftp(server: ServerProfile, password: string | null): Promise<Remote> {
  const client = new SftpClient();
  let fingerprint: string | undefined;
  const options: Record<string, any> = {
    host: server.host,
    port: server.port,
    username: server.user,
    readyTimeout: TIMEOUT,
    hostVerifier: (key: Buffer) => {
      fingerprint = "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
      return !server.fingerprint || server.fingerprint === fingerprint;
    },
  };
  if (server.auth === "key") {
    if (server.keyPath) {
      const path = server.keyPath.replace(/^~(?=[/\\]|$)/, homedir());
      try {
        options.privateKey = readFileSync(path);
      } catch {
        throw E("remote.keyRead", { path: server.keyPath });
      }
      if (password) options.passphrase = password;
    } else if (process.env.SSH_AUTH_SOCK) {
      options.agent = process.env.SSH_AUTH_SOCK;
    } else if (process.platform === "win32" && existsSync("\\\\.\\pipe\\openssh-ssh-agent")) {
      options.agent = "\\\\.\\pipe\\openssh-ssh-agent";
    } else {
      throw E("remote.noKey");
    }
  } else {
    if (!password) throw E("remote.noPassword");
    options.password = password;
  }
  try {
    await client.connect(options);
  } catch (err: any) {
    if (server.fingerprint && fingerprint && fingerprint !== server.fingerprint) {
      throw new FingerprintMismatch(server.fingerprint, fingerprint);
    }
    throw friendly(err);
  }
  return {
    fingerprint,
    home: async () => client.cwd(),
    async list(dir) {
      const items = await client.list(dir);
      return items.map((i: any) => ({ name: i.name, dir: i.type === "d", size: i.size }));
    },
    async ensureDir(dir) {
      if (!(await client.exists(dir))) await client.mkdir(dir, true);
    },
    async put(local, remote) {
      await client.fastPut(local, remote);
    },
    async remove(file) {
      await client.delete(file, true);
    },
    async removeDirIfEmpty(dir) {
      return client.rmdir(dir, false).then(
        () => true,
        () => false,
      );
    },
    async close() {
      await client.end().catch(() => {});
    },
  };
}

async function connectFtp(server: ServerProfile, password: string | null): Promise<Remote> {
  const client = new ftp.Client(TIMEOUT);
  if (!password) throw E("remote.noPassword");
  try {
    await client.access({
      host: server.host,
      port: server.port,
      user: server.user,
      password,
      secure: server.protocol === "ftps",
      secureOptions: { rejectUnauthorized: !server.trustCert },
    });
  } catch (err: any) {
    client.close();
    throw friendly(err);
  }
  // basic-ftp does one thing at a time; chain every call so callers can't overlap.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };
  return {
    home: () => serial(() => client.pwd()),
    list: (dir) =>
      serial(async () => {
        const items = await client.list(dir);
        return items
          .filter((i) => i.name !== "." && i.name !== "..")
          .map((i) => ({ name: i.name, dir: i.isDirectory, size: i.size }));
      }),
    ensureDir: (dir) =>
      serial(async () => {
        await client.ensureDir(dir);
        await client.cd("/");
      }),
    put: (local, remote) =>
      serial(async () => {
        const source = server.protocol === "ftps" && IS_BUN ? flushedUpload(client, local) : local;
        await client.uploadFrom(source, remote);
      }),
    remove: (file) => serial(async () => void (await client.remove(file, true))),
    removeDirIfEmpty: (dir) =>
      serial(() =>
        client.removeEmptyDir(dir).then(
          () => true,
          () => false,
        ),
      ),
    close: async () => client.close(),
  };
}

const IS_BUN = typeof (globalThis as any).Bun !== "undefined";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Bun (1.3.x) ends a TLS data connection before its write buffer has gone out, so an FTPS server
// keeps only the first 32 KB and answers 451. Hold the end of the stream until the data socket
// has flushed; Node and FileZilla don't need this.
function flushedUpload(client: ftp.Client, local: string): Readable {
  const large = statSync(local).size > 16 * 1024;
  return Readable.from(
    (async function* () {
      yield* createReadStream(local);
      if (!large) return;
      while ((client.ftp.dataSocket?.writableLength ?? 0) > 0) await sleep(10);
      await sleep(200);
    })(),
    { objectMode: false },
  );
}

function friendly(err: any): Error {
  const msg = String(err?.message ?? err);
  if (/ENOTFOUND|getaddrinfo/i.test(msg)) return E("remote.hostNotFound");
  if (/ECONNREFUSED/i.test(msg)) return E("remote.refused");
  if (/ETIMEDOUT|timed out|Timeout/i.test(msg)) return E("remote.timeout");
  if (/authentication|auth fail|530|Login incorrect|All configured authentication methods failed/i.test(msg))
    return E("remote.auth");
  if (/self.signed|certificate|CERT_/i.test(msg)) return E("remote.cert");
  if (/AUTH TLS|534|SSL/i.test(msg)) return E("remote.noFtps");
  return new Error(msg.replace(/^Error:\s*/, ""));
}

export const join = posix.join;
