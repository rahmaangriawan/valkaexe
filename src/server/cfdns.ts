/**
 * Cloudflare DNS records of the tunnel.
 *
 * `cloudflared tunnel route dns` can create a record but not delete one. The
 * cert.pem that `cloudflared tunnel login` writes holds an API token for the
 * zone that was authorized, the same token cloudflared creates records with, so
 * it is used here to list and delete them.
 *
 * Only CNAMEs pointing at this machine's tunnel are ever touched.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { E } from "../shared/messages";

const CERT = join(homedir(), ".cloudflared", "cert.pem");
const API = "https://api.cloudflare.com/client/v4";

interface CertToken {
  zoneID: string;
  apiToken: string;
}

export interface TunnelRecord {
  id: string;
  name: string;
}

function certToken(): CertToken {
  let pem: string;
  try {
    pem = readFileSync(CERT, "utf8");
  } catch {
    throw E("dns.noToken");
  }
  const block = pem.match(/-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]*?)-----END/);
  if (!block) throw E("dns.noToken");
  try {
    const data = JSON.parse(Buffer.from(block[1]!.replace(/\s+/g, ""), "base64").toString("utf8"));
    if (typeof data.zoneID !== "string" || typeof data.apiToken !== "string") throw new Error();
    return { zoneID: data.zoneID, apiToken: data.apiToken };
  } catch {
    throw E("dns.noToken");
  }
}

async function call<T>(token: CertToken, method: string, path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}/zones/${token.zoneID}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token.apiToken}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err: any) {
    throw E("dns.api", { error: String(err?.message ?? err) });
  }
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    const error = data.errors?.map((e: any) => e.message).join("; ") || `HTTP ${res.status}`;
    throw E("dns.api", { error });
  }
  return data.result as T;
}

const target = (tunnelId: string) => `${tunnelId}.cfargotunnel.com`;

/** Name of the zone the login authorized, e.g. "example.com". */
export async function zoneName(): Promise<string> {
  const zone = await call<{ name: string }>(certToken(), "GET", "");
  return zone.name;
}

/** Every CNAME in the zone that points at this tunnel. */
export async function listTunnelRecords(tunnelId: string): Promise<TunnelRecord[]> {
  const token = certToken();
  const out: TunnelRecord[] = [];
  for (let page = 1; ; page++) {
    const list = await call<{ id: string; name: string; content: string }[]>(
      token,
      "GET",
      `/dns_records?type=CNAME&content=${encodeURIComponent(target(tunnelId))}&per_page=100&page=${page}`,
    );
    for (const r of list) if (r.content === target(tunnelId)) out.push({ id: r.id, name: r.name });
    if (list.length < 100) break;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Deletes the CNAME for `host` if it points at this tunnel. Returns false when there was none. */
export async function deleteTunnelRecord(tunnelId: string, host: string): Promise<boolean> {
  const name = host.trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(name)) throw E("dns.host", { host });
  const token = certToken();
  const list = await call<{ id: string; name: string; content: string }[]>(
    token,
    "GET",
    `/dns_records?type=CNAME&name=${encodeURIComponent(name)}`,
  );
  // Exact name and our tunnel only: never anything else in the zone.
  const mine = list.filter((r) => r.name === name && r.content === target(tunnelId));
  for (const r of mine) await call(token, "DELETE", `/dns_records/${r.id}`);
  return mine.length > 0;
}
