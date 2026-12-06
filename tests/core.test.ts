import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommand, detect, scan } from "../src/server/detect";
import { servable } from "../src/server/publicfiles";
import { busyPortFromLog } from "../src/server/procs";
import { compareVersions, selectPlatformAsset } from "../src/server/updater";
import { formatMsg, LamError, pickLocale } from "../src/shared/i18n";
import "../src/shared/messages";

const tmpRoot = mkdtempSync(join(tmpdir(), "palka-core-test-"));

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("detect & buildCommand", () => {
  test("detects Vite + pnpm project and builds port command", () => {
    const dir = join(tmpRoot, "vite-app");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "@acme/my-vite",
        scripts: { dev: "vite" },
        devDependencies: { vite: "^6.0.0" },
      }),
    );
    writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    const d = detect(dir);
    expect(d.name).toBe("my-vite");
    expect(d.kind).toBe("node");
    expect(d.pm).toBe("pnpm");
    expect(d.framework).toBe("Vite");
    expect(d.script).toBe("dev");

    const cmd = buildCommand({
      id: "my-vite",
      name: "my-vite",
      path: dir,
      kind: "node",
      port: 4100,
      pm: "pnpm",
      script: "dev",
      createdAt: "",
    });
    expect(cmd).toBe("pnpm run dev --port 4100 --strictPort");
  });

  test("scan discovers static index.html and node projects without descending into projects", () => {
    const parent = join(tmpRoot, "workspace");
    const staticSite = join(parent, "landing");
    const nested = join(staticSite, "ignored-sub");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(staticSite, "index.html"), "<h1>Hello</h1>");
    writeFileSync(join(nested, "index.html"), "<h1>Sub</h1>");

    const found = scan(parent);
    expect(found.map((f) => f.name)).toEqual(["landing"]);
  });
});

describe("publicfiles security policy", () => {
  test("blocks secrets, dotfiles, and node_modules while allowing .htaccess and .well-known", () => {
    const proj = join(tmpRoot, "sec-site");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, ".palkaignore"), "!downloads/*.zip\ndrafts/\n");

    expect(servable(proj, "index.html", false)).toBe(true);
    expect(servable(proj, ".env", false)).toBe(false);
    expect(servable(proj, ".git/config", false)).toBe(false);
    expect(servable(proj, "node_modules/pkg/index.js", false)).toBe(false);
    expect(servable(proj, "db.sqlite", false)).toBe(false);
    expect(servable(proj, "id_rsa", false)).toBe(false);
    expect(servable(proj, ".htaccess", false)).toBe(true);
    expect(servable(proj, ".well-known/acme-challenge/tok", false)).toBe(true);
    expect(servable(proj, "backup.zip", false)).toBe(false);
    expect(servable(proj, "downloads/kit.zip", false)).toBe(true);
    expect(servable(proj, "drafts/post.html", false)).toBe(false);
  });
});

describe("i18n, port log detection, & updater", () => {
  test("LamError formats English and Indonesian messages", () => {
    const err = new LamError("port.taken", { port: 4100, name: "demo" });
    expect(formatMsg(err.msg, "en")).toContain("4100");
    expect(formatMsg(err.msg, "id")).toContain("sudah dipakai");
    expect(pickLocale("id-ID,en;q=0.9")).toBe("id");
    expect(pickLocale("fr-FR")).toBe("en");
  });

  test("busyPortFromLog identifies port collisions", () => {
    expect(busyPortFromLog(["Error: listen EADDRINUSE: address already in use :::3000"])).toEqual({
      inUse: true,
      port: 3000,
    });
  });

  test("compareVersions and selectPlatformAsset handle win32 and darwin", () => {
    expect(compareVersions("0.2.7", "0.2.6")).toBe(1);
    expect(compareVersions("0.2.6", "0.2.6")).toBe(0);
    expect(compareVersions("0.2.5", "0.2.6")).toBe(-1);

    const manifest = {
      version: "0.3.0",
      url: "releases/0.3.0/Palka-0.3.0.tar.gz",
      sha256: "a".repeat(64),
      x64: { url: "releases/0.3.0/Palka-0.3.0-x86_64.tar.gz", sha256: "b".repeat(64) },
      windows: {
        x64: { url: "releases/0.3.0/Palka-0.3.0-windows-x64.zip", sha256: "c".repeat(64), size: 12345 },
      },
    };

    expect(selectPlatformAsset(manifest, "darwin", "arm64").url).toBe("releases/0.3.0/Palka-0.3.0.tar.gz");
    expect(selectPlatformAsset(manifest, "darwin", "x64").url).toBe("releases/0.3.0/Palka-0.3.0-x86_64.tar.gz");
    expect(selectPlatformAsset(manifest, "win32", "x64").url).toBe("releases/0.3.0/Palka-0.3.0-windows-x64.zip");
    expect(() => selectPlatformAsset({ version: "0.3.0", url: "x", sha256: "a".repeat(64) }, "win32", "x64")).toThrow();
  });
});
