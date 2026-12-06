import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoot = mkdtempSync(join(tmpdir(), "palka-srv-test-"));
const homeDir = join(tmpRoot, "palka-home");
const siteDir = join(tmpRoot, "demo-site");
const PORT = 17777;
const GW_PORT = 17778;
const SHARE_PORT = 17779;

let proc: ReturnType<typeof Bun.spawn> | undefined;

async function waitForHealth() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (r.ok) return await r.json();
    } catch {}
    await Bun.sleep(150);
  }
  throw new Error("Daemon failed to respond on /api/health");
}

beforeAll(async () => {
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(siteDir, { recursive: true });
  writeFileSync(join(siteDir, "index.html"), "<h1>Palka Smoke</h1>");
  writeFileSync(join(siteDir, ".env"), "SECRET_KEY=supersecretvalue");

  const projectRoot = join(import.meta.dir, "..");
  proc = Bun.spawn(["bun", join(projectRoot, "src", "main.ts"), "daemon", "run"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      PALKA_PORT: String(PORT),
      PALKA_GATEWAY_PORT: String(GW_PORT),
      PALKA_SHARE_PORT: String(SHARE_PORT),
      PALKA_HOME: homeDir,
      PALKA_APP_HOME: homeDir,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  await waitForHealth();
});

afterAll(async () => {
  if (proc) {
    proc.kill();
    await proc.exited;
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("daemon API & gateway integration", () => {
  test("health, host guard, static app lifecycle, traversal protection, and gateway", async () => {
    const h = await fetch(`http://127.0.0.1:${PORT}/api/health`).then((r) => r.json() as Promise<any>);
    expect(h.ok).toBe(true);
    expect(h.version).toBe("0.2.6");
    expect(h.platform).toBe(process.platform);

    // Host header guard rejects foreign Host
    const badHost = await fetch(`http://127.0.0.1:${PORT}/api/apps`, {
      headers: { Host: "evil.example.com" },
    });
    expect(badHost.status).toBe(403);

    // Register static app
    const added = await fetch(`http://127.0.0.1:${PORT}/api/apps`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `http://localhost:${PORT}` },
      body: JSON.stringify({ path: siteDir, name: "Smoke Site" }),
    }).then((r) => r.json() as Promise<any>);
    expect(added.id).toBe("smoke-site");
    expect(added.port).toBeGreaterThanOrEqual(4100);

    // Start static app
    const started = await fetch(`http://127.0.0.1:${PORT}/api/apps/smoke-site/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `http://localhost:${PORT}` },
      body: "{}",
    }).then((r) => r.json() as Promise<any>);
    expect(started.status).toBe("running");

    // Static server serves index.html and blocks .env + traversal
    const okRes = await fetch(`http://127.0.0.1:${added.port}/`);
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain("Palka Smoke");

    const envRes = await fetch(`http://127.0.0.1:${added.port}/.env`);
    expect(envRes.status).toBe(404);

    const travRes = await fetch(`http://127.0.0.1:${added.port}/..%5c..%5cetc/passwd`);
    expect(travRes.status).toBe(403);

    // Gateway proxies *.localhost via Host header
    const gwRes = await fetch(`http://127.0.0.1:${GW_PORT}/`, {
      headers: { Host: `smoke-site.localhost:${GW_PORT}` },
    });
    expect(gwRes.status).toBe(200);
    expect(await gwRes.text()).toContain("Palka Smoke");

    // Stop and delete app
    const stopped = await fetch(`http://127.0.0.1:${PORT}/api/apps/smoke-site/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `http://localhost:${PORT}` },
      body: "{}",
    }).then((r) => r.json() as Promise<any>);
    expect(stopped.status).toBe("stopped");

    const del = await fetch(`http://127.0.0.1:${PORT}/api/apps/smoke-site`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Origin: `http://localhost:${PORT}` },
      body: "{}",
    }).then((r) => r.json() as Promise<any>);
    expect(del.ok).toBe(true);
  });
});
