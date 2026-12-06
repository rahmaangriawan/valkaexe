/**
 * Finding cloudflared, and downloading it when it is missing.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { platform } from "../platform";
import { E } from "../shared/messages";
import { HOME_DIR } from "./paths";

export const BIN_DIR = platform.binDir(HOME_DIR);
const LOCAL = join(BIN_DIR, platform.cloudflaredBinName());
const RELEASE = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
const MAX_BYTES = 200 * 1024 * 1024;

/** The cloudflared to run: PATH first, then OS install dirs and downloaded copy. */
export function find(): string | null {
  const searchPath = [process.env.PATH ?? "", ...platform.extraCloudflaredDirs(), BIN_DIR]
    .filter(Boolean)
    .join(platform.delimiter);
  return Bun.which("cloudflared", { PATH: searchPath });
}

export const brewAvailable = () =>
  platform.id === "darwin" &&
  Bun.which("brew", { PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin` }) !== null;

let running: Promise<void> | null = null;

interface Asset {
  name: string;
  browser_download_url: string;
  size: number;
  /** "sha256:<hex>", published by GitHub for each release asset. */
  digest?: string | null;
}

function expectedSha(asset: Asset): string | null {
  return asset.digest?.match(/^sha256:([0-9a-f]{64})$/i)?.[1]?.toLowerCase() ?? null;
}

async function download(): Promise<void> {
  const name = platform.cloudflaredAssetName(process.arch);
  const headers = { "User-Agent": "Palka", Accept: "application/vnd.github+json" };

  const res = await fetch(RELEASE, { headers }).catch(() => null);
  if (!res?.ok) throw E("cloudflared.release", { status: String(res?.status ?? "network") });
  const release = (await res.json()) as { tag_name: string; assets: Asset[] };
  const asset = release.assets.find((a) => a.name === name);
  if (!asset) throw E("cloudflared.noAsset", { name, version: release.tag_name });
  const sha = expectedSha(asset);
  if (!sha) throw E("cloudflared.noChecksum", { name });
  if (asset.size > MAX_BYTES) throw E("cloudflared.tooBig");

  const file = await fetch(asset.browser_download_url, { headers: { "User-Agent": "Palka" } }).catch(() => null);
  if (!file?.ok) throw E("cloudflared.download", { status: String(file?.status ?? "network") });
  const data = new Uint8Array(await file.arrayBuffer());
  const actual = createHash("sha256").update(data).digest("hex");
  if (actual !== sha) throw E("cloudflared.checksum");

  try {
    platform.installCloudflaredBinary(data, LOCAL, name);
  } catch (err: any) {
    throw E("cloudflared.unpack", { error: String(err?.message ?? err) });
  }
}

export function install(): Promise<void> {
  if (find()) return Promise.resolve();
  running ??= download().finally(() => {
    running = null;
  });
  return running;
}

export const installing = () => running !== null;
export const downloaded = () => existsSync(LOCAL);
