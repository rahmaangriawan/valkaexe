import dashboard from "../web/index.html";
import { platform } from "../platform";
import { detect, scan } from "./detect";
import { allocatePort, validatePort } from "./ports";
import { localUrl, startGateway } from "./gateway";
import * as procs from "./procs";
import * as stats from "./stats";
import * as access from "./access";
import * as tunnel from "./tunnel";
import * as shellenv from "./shellenv";
import * as cloudflared from "./cloudflared";
import { autostartStatus, setAutostart } from "./autostart";
import { addApp, getApp, listApps, makeId, removeApp, updateApp, type AppConfig, type DeployTarget } from "./registry";
import * as deploy from "./deploy";
import { ensureIgnoreFile, hasIgnoreFile } from "./publicfiles";
import * as updater from "./updater";
import { connect } from "./remote";
import {
  addServer,
  getServer,
  listServers,
  parseServer,
  removeServer,
  serverPassword,
  serverView,
  updateServer,
} from "./servers";
import { formatMsg, LamError, pickLocale, toMsg, type Msg, type Params } from "../shared/i18n";
import { E, M, type MsgCode } from "../shared/messages";

const PORT = Number(process.env.PALKA_PORT) || 7777;
const EDITORS = ["Visual Studio Code", "Cursor", "Zed", "Windsurf"];

class HttpError extends LamError {
  constructor(
    public status: number,
    code: MsgCode,
    params?: Params,
  ) {
    super(code, params);
  }
}

const json = (data: unknown, status = 200) => Response.json(data, { status });

/**
 * The API can start arbitrary commands, so it only answers requests that come
 * from the dashboard itself: loopback Host, same-origin Origin, JSON bodies.
 */
function guard(req: Request) {
  const allowed = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
  if (!allowed.includes(req.headers.get("host") ?? "")) throw new HttpError(403, "http.host");
  const origin = req.headers.get("origin");
  if (origin && !allowed.includes(origin.replace(/^https?:\/\//, ""))) {
    throw new HttpError(403, "http.origin");
  }
  if (req.method !== "GET" && !req.headers.get("content-type")?.includes("application/json")) {
    throw new HttpError(415, "http.contentType");
  }
}

type Handler = (req: Bun.BunRequest<any>) => Response | Promise<Response>;

function api(handler: Handler): Handler {
  return async (req) => {
    try {
      guard(req);
      return await handler(req);
    } catch (err: any) {
      // `error` is English for scripts and logs; the dashboard translates `code`.
      const { code, params } = toMsg(err);
      return json({ error: formatMsg({ code, params }, "en"), code, params }, err instanceof HttpError ? err.status : 400);
    }
  };
}

async function body(req: Request): Promise<Record<string, any>> {
  const data = await req.json().catch(() => null);
  if (!data || typeof data !== "object") throw new HttpError(400, "http.body");
  return data;
}

function requireApp(id: string): AppConfig {
  const app = getApp(id);
  if (!app) throw new HttpError(404, "app.notFound");
  return app;
}

/** Apps that are starting or running: an update queued with "Later" waits until this is 0. */
const activeApps = () => listApps().filter((a) => ["running", "starting"].includes(procs.getStatus(a.id).status)).length;

/** The share as the UI and CLI see it: `link` is the address to hand out (private link while protected). */
const shareView = (id: string) => {
  const share = tunnel.getShare(id);
  return share && { ...share, link: access.link(id, share.url) };
};

const view = (app: AppConfig) => {
  const state = procs.getStatus(app.id);
  return {
    ...app,
    ...state,
    localUrl: localUrl(app.id),
    usage: stats.usage(state.pid),
    share: shareView(app.id),
    access: access.view(app.id),
    publicHost: tunnel.publicHost(app),
    /** A DNS record for publicHost exists (Palka created it). */
    dnsRecord: tunnel.isRouted(tunnel.publicHost(app)),
    deploy: deploy.listStatus(app),
    palkaignore: hasIgnoreFile(app.path),
  };
};

/** Connects with a profile from the request (saved or not) and looks around. */
async function probe(data: Record<string, any>) {
  const saved = data.id ? getServer(String(data.id)) : undefined;
  const profile = { ...parseServer(data, saved), id: saved?.id ?? "probe", createdAt: "" };
  // A test of an unsaved profile pins nothing yet; the result shows the key to pin.
  if (!saved && !data.fingerprint) profile.fingerprint = undefined;
  const password = data.password ? String(data.password) : saved ? await serverPassword(saved.id) : null;
  const remote = await connect(profile, password);
  try {
    const home = await remote.home();
    const dir = data.dir ? deploy.resolveRemote(String(data.dir), home) : home;
    if (data.mkdir) {
      const name = String(data.mkdir).trim();
      if (!/^[\w.-]+$/.test(name) || name === "." || name === "..") throw new HttpError(400, "server.folderName");
      await remote.ensureDir(`${dir.replace(/\/$/, "")}/${name}`);
    }
    const entries = await remote.list(dir);
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    return {
      ok: true,
      fingerprint: remote.fingerprint,
      home,
      dir,
      entries: entries.slice(0, 300),
      kind: deploy.classifyFolder(entries),
      blocked: deploy.rootReason(dir, home, entries),
    };
  } finally {
    await remote.close();
  }
}

function parseTarget(app: AppConfig, data: Record<string, any>): DeployTarget {
  const current = app.deployTargets?.find((t) => t.id === data.id);
  const serverId = String(data.serverId ?? current?.serverId ?? "");
  if (!getServer(serverId)) throw new HttpError(400, "deploy.pickServer");
  const remoteDir = String(data.remoteDir ?? current?.remoteDir ?? "").trim();
  // "/" or "~" may be the login folder of an FTP account locked to a web root: allowed.
  // Whether a folder is safe needs its listing, so deploy.rootReason decides at browse and deploy time.
  if (!remoteDir) throw new HttpError(400, "deploy.pickSubfolder");
  let siteUrl = String(data.siteUrl ?? current?.siteUrl ?? "").trim() || undefined;
  if (siteUrl) {
    if (!/^https?:\/\//.test(siteUrl)) siteUrl = "https://" + siteUrl;
    try {
      new URL(siteUrl);
    } catch {
      throw new HttpError(400, "deploy.siteUrl");
    }
  }
  const name = String(data.name ?? current?.name ?? "").trim() || "Production";
  const others = (app.deployTargets ?? []).filter((t) => t.id !== current?.id);
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "target";
  let id = current?.id ?? base;
  for (let n = 2; !current && others.some((t) => t.id === id); n++) id = `${base}-${n}`;
  const pick = <K extends keyof DeployTarget>(k: K): DeployTarget[K] | undefined => (k in data ? data[k] : current?.[k]);
  const buildScript = pick("buildScript");
  const outputDir = pick("outputDir");
  return {
    id,
    name,
    serverId,
    remoteDir,
    siteUrl,
    buildScript: buildScript === undefined || buildScript === "" ? undefined : buildScript,
    outputDir: outputDir ? String(outputDir).trim() || undefined : undefined,
    exclude: Array.isArray(pick("exclude")) ? pick("exclude")!.map(String).filter(Boolean) : undefined,
    includeMaps: Boolean(pick("includeMaps")) || undefined,
    isDefault: Boolean(data.isDefault ?? current?.isDefault ?? !others.length) || undefined,
  };
}

async function run(_cmd: string[]): Promise<{ code: number; out: string }> {
  return { code: 1, out: "" };
}

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  idleTimeout: 0, // log streams stay open
  development: process.env.NODE_ENV !== "production" && { hmr: false },
  routes: {
    "/": dashboard,

    "/api/health": {
      GET: api(() => json({ ok: true, version: updater.VERSION, pid: process.pid, platform: platform.id })),
    },

    "/api/update": {
      GET: api(() => json(updater.status())),
      POST: api(async (req) => {
        const data = await body(req);
        if (typeof data.enabled === "boolean") updater.setEnabled(data.enabled);
        if (data.action === "check") await updater.checkNow();
        else if (data.action === "cancelLater") updater.cancelLater();
        else if (data.action === "install") {
          try {
            // when: "later" waits until no app runs (and installs at once when none does).
            if (data.when === "later") updater.installLater(activeApps);
            else updater.startInstall();
          } catch (err: any) {
            throw new HttpError(409, "update.cannot", { error: err.message });
          }
        }
        return json(updater.status());
      }),
    },

    "/api/apps": {
      GET: api(async () => {
        await stats.refresh(procs.runningPids());
        return json(listApps().map(view));
      }),
      POST: api(async (req) => {
        const data = await body(req);
        const found = detect(String(data.path ?? ""));
        if (listApps().some((a) => a.path === found.path)) {
          throw new HttpError(409, "app.registered");
        }
        const name = String(data.name || found.name).trim();
        const port =
          data.port != null ? validatePort(data.port, listApps()) : await allocatePort(listApps());
        const app: AppConfig = {
          id: makeId(name),
          name,
          path: found.path,
          kind: found.kind,
          port,
          pm: found.pm,
          framework: found.framework,
          script: data.script || found.script,
          command: data.command?.trim() || undefined,
          group: data.group?.trim() || undefined,
          createdAt: new Date().toISOString(),
        };
        addApp(app);
        return json(view(app), 201);
      }),
    },

    "/api/detect": {
      POST: api(async (req) => {
        const data = await body(req);
        const found = detect(String(data.path ?? ""));
        return json({
          ...found,
          suggestedPort: await allocatePort(listApps()),
          registered: listApps().some((a) => a.path === found.path),
        });
      }),
    },

    "/api/scan": {
      POST: api(async (req) => {
        const data = await body(req);
        const registered = new Set(listApps().map((a) => a.path));
        const found = scan(String(data.path ?? ""));
        // `all` keeps registered projects in the list (flagged), for the dashboard's scan dialog.
        if (data.all) return json(found.map((d) => ({ ...d, registered: registered.has(d.path) })));
        return json(found.filter((d) => !registered.has(d.path)));
      }),
    },

    "/api/bulk": {
      POST: api(async (req) => {
        const data = await body(req);
        if (data.action !== "start" && data.action !== "stop") {
          throw new HttpError(400, "app.bulkAction");
        }
        const targets = listApps().filter((a) => data.group == null || (a.group ?? "") === data.group);
        const results = await Promise.all(
          targets.map(async (app) => {
            try {
              if (data.action === "start") await procs.start(app);
              else {
                await tunnel.unshare(app.id, "stopped");
                await procs.stop(app.id);
              }
              return { id: app.id, name: app.name };
            } catch (err: any) {
              return { id: app.id, name: app.name, error: toMsg(err) };
            }
          }),
        );
        return json({ results });
      }),
    },

    "/api/autostart": {
      GET: api(async () => json(await autostartStatus())),
      POST: api(async (req) => {
        const { enabled } = await body(req);
        return json(await setAutostart(Boolean(enabled)));
      }),
    },

    "/api/env": {
      GET: api(() => json(shellenv.info())),
      POST: api(async (req) => {
        const data = await body(req);
        if (data.manual !== undefined) shellenv.setManual(data.manual ? String(data.manual) : null);
        if (data.refresh) await shellenv.refresh();
        return json(shellenv.info());
      }),
    },

    "/api/tunnel/install": {
      POST: api(async () => {
        await cloudflared.install();
        return json(tunnel.tunnelStatus());
      }),
    },

    "/api/tunnel": {
      GET: api(() => json(tunnel.tunnelStatus())),
      POST: api(async (req) => {
        const data = await body(req);
        if (data.domain != null) tunnel.setDomain(String(data.domain));
        if (data.cancelLogin) tunnel.cancelLogin();
        if (data.login) tunnel.login();
        return json(tunnel.tunnelStatus());
      }),
    },

    "/api/pick-folder": {
      POST: api(async (req) => {
        const { lang } = await body(req);
        const prompt = formatMsg({ code: "folder.prompt" }, pickLocale(String(lang ?? "")));
        const selected = await platform.desktop.pickFolder(prompt);
        return json({ path: selected });
      }),
    },

    "/api/apps/:id": {
      PATCH: api(async (req) => {
        const app = requireApp(req.params.id);
        const data = await body(req);
        const patch: Partial<AppConfig> = {};
        if (data.name != null) patch.name = String(data.name).trim() || app.name;
        if (data.port != null) patch.port = validatePort(data.port, listApps(), app.id);
        if (data.script != null) patch.script = String(data.script);
        if (data.command != null) patch.command = String(data.command).trim() || undefined;
        if (data.group != null) patch.group = String(data.group).trim() || undefined;
        if (data.autostart != null) patch.autostart = Boolean(data.autostart);
        if (data.subdomain != null) patch.subdomain = tunnel.validateSubdomain(String(data.subdomain), listApps(), app.id);
        const oldHost = tunnel.publicHost(app);
        const next = updateApp(app.id, patch);
        let warning: Msg | undefined;
        if (tunnel.subdomainOf(next) !== tunnel.subdomainOf(app)) {
          // A shared app moves to its new address right away…
          if (tunnel.getShare(app.id)?.mode === "named") {
            await tunnel.unshare(app.id);
            tunnel.share(next);
          }
          // …and the old address's DNS record goes away.
          if (tunnel.isRouted(oldHost)) {
            await tunnel.removeDns(oldHost!, []).catch((err) => {
              warning = M("dns.oldRecord", { host: oldHost!, error: toMsg(err) });
            });
          }
        }
        return json({ ...view(next), warning });
      }),
      DELETE: api(async (req) => {
        const app = requireApp(req.params.id);
        const host = tunnel.publicHost(app);
        await tunnel.unshare(app.id);
        await procs.stop(app.id);
        procs.forget(app.id);
        removeApp(app.id);
        access.forget(app.id);
        // Best effort: a removed app leaves no public address behind.
        if (tunnel.isRouted(host)) await tunnel.removeDns(host!, []).catch(() => {});
        return json({ ok: true });
      }),
    },

    "/api/tunnel/dns": {
      GET: api(async () => json(await tunnel.listDns(listApps()))),
      DELETE: api(async (req) => {
        const { host } = await body(req);
        await tunnel.removeDns(String(host ?? ""), listApps());
        return json(await tunnel.listDns(listApps()));
      }),
    },

    "/api/servers": {
      GET: api(async () => json(await Promise.all(listServers().map(serverView)))),
      POST: api(async (req) => {
        const data = await body(req);
        const profile = parseServer(data);
        if (profile.auth === "password" && !data.password) throw new HttpError(400, "server.passwordRequired");
        const server = await addServer(profile, data.password ? String(data.password) : undefined);
        return json(await serverView(server), 201);
      }),
    },

    "/api/servers/test": {
      POST: api(async (req) => json(await probe(await body(req)))),
    },

    "/api/servers/:id": {
      PATCH: api(async (req) => {
        const current = getServer(req.params.id);
        if (!current) throw new HttpError(404, "server.notFound");
        const data = await body(req);
        const next = await updateServer(current.id, parseServer(data, current), data.password ? String(data.password) : undefined);
        return json(await serverView(next));
      }),
      DELETE: api(async (req) => {
        const users = listApps().filter((a) => a.deployTargets?.some((t) => t.serverId === req.params.id));
        if (users.length) {
          throw new HttpError(409, "server.inUse", { names: users.map((a) => a.name).join(", ") });
        }
        await removeServer(req.params.id);
        return json({ ok: true });
      }),
    },

    "/api/servers/:id/browse": {
      POST: api(async (req) => {
        if (!getServer(req.params.id)) throw new HttpError(404, "server.notFound");
        const data = await body(req);
        return json(await probe({ ...data, id: req.params.id, password: undefined }));
      }),
    },

    "/api/apps/:id/deploy": {
      GET: api((req) => json(deploy.summary(requireApp(req.params.id)))),
    },

    "/api/apps/:id/deploy/:op": {
      POST: api(async (req) => {
        const app = requireApp(req.params.id);
        const data = await body(req);
        switch (req.params.op) {
          case "target": {
            const target = parseTarget(app, data);
            let targets = (app.deployTargets ?? []).filter((t) => t.id !== target.id);
            if (target.isDefault) targets = targets.map((t) => ({ ...t, isDefault: undefined }));
            updateApp(app.id, { deployTargets: [...targets, target] });
            return json({ target, summary: deploy.summary(getApp(app.id)!) });
          }
          case "delete-target": {
            if (deploy.getState(app.id).targetId === data.targetId) throw new HttpError(409, "deploy.busyTarget");
            deploy.deleteSnapshots(app.id, String(data.targetId));
            const targets = (app.deployTargets ?? []).filter((t) => t.id !== data.targetId);
            if (targets.length && !targets.some((t) => t.isDefault)) targets[0] = { ...targets[0]!, isDefault: true };
            updateApp(app.id, { deployTargets: targets.length ? targets : undefined });
            return json({ summary: deploy.summary(getApp(app.id)!) });
          }
          case "plan":
            return json(
              await deploy.makePlan(app, String(data.targetId), {
                build: data.build !== false,
                snapshotId: typeof data.snapshotId === "string" ? data.snapshotId : undefined,
              }),
            );
          case "delete-snapshots":
            if (deploy.getState(app.id).targetId === data.targetId) throw new HttpError(409, "deploy.busyTarget");
            deploy.deleteSnapshots(app.id, String(data.targetId), typeof data.snapshotId === "string" ? data.snapshotId : undefined);
            return json({ summary: deploy.summary(app) });
          case "run":
            return json(deploy.startRun(app, String(data.planId), data.ack ?? {}));
          case "cancel":
            deploy.cancel(app.id);
            return json({ ok: true });
          default:
            throw new HttpError(404, "deploy.unknownAction");
        }
      }),
    },

    "/api/apps/:id/logs": {
      GET: api((req) => {
        const app = requireApp(req.params.id);
        const encoder = new TextEncoder();
        let cleanup = () => {};
        const stream = new ReadableStream({
          start(controller) {
            const send = (line: procs.LogLine) =>
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(line)}\n\n`));
            for (const line of procs.getLogs(app.id)) send(line);
            const unsubscribe = procs.subscribe(app.id, send);
            const beat = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), 20_000);
            cleanup = () => {
              unsubscribe();
              clearInterval(beat);
            };
            req.signal.addEventListener("abort", cleanup);
          },
          cancel: () => cleanup(),
        });
        return new Response(stream, {
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
        });
      }),
    },

    "/api/apps/:id/access": {
      POST: api(async (req) => {
        const app = requireApp(req.params.id);
        const data = await body(req);
        const patch: access.AccessPatch = {};
        if (data.protected != null) patch.protected = Boolean(data.protected);
        if (data.password != null) patch.password = String(data.password);
        if (data.duration != null) patch.duration = String(data.duration) as access.Duration;
        if (data.revoke) patch.revoke = true;
        if (data.lang != null) patch.lang = String(data.lang) as access.AccessPatch["lang"];
        if (data.sender !== undefined) patch.sender = data.sender === null ? null : String(data.sender);
        await access.update(app.id, patch);
        return json(view(app));
      }),
    },

    "/api/apps/:id/:action": {
      POST: api(async (req) => {
        const app = requireApp(req.params.id);
        switch (req.params.action) {
          case "start":
            await procs.start(app);
            break;
          case "stop":
            await tunnel.unshare(app.id, "stopped");
            await procs.stop(app.id);
            break;
          case "share":
            if (procs.getStatus(app.id).status !== "running") {
              throw new HttpError(409, "app.shareNotRunning");
            }
            {
              const data = await req.json().catch(() => null);
              tunnel.share(app, data?.lang === "id" || data?.lang === "en" ? data.lang : undefined);
            }
            break;
          case "unshare":
            await tunnel.unshare(app.id);
            break;
          case "restart":
            await procs.stop(app.id);
            await procs.start(app);
            break;
          case "finder":
            await platform.desktop.openFolder(app.path);
            break;
          case "terminal":
            await platform.desktop.openTerminal(app.path);
            break;
          case "editor": {
            const opened = await platform.desktop.openEditor(app.path, EDITORS);
            if (!opened) throw new HttpError(400, "app.noEditor", { list: EDITORS.join(", ") });
            break;
          }
          case "palkaignore": {
            const data = await req.json().catch(() => null);
            const file = ensureIgnoreFile(app.path, data?.lang === "id" ? "id" : "en");
            const opened = await platform.desktop.openEditor(file, EDITORS);
            if (!opened) await platform.desktop.openTextFile(file);
            break;
          }
          default:
            throw new HttpError(404, "http.unknownAction");
        }
        return json(view(app));
      }),
    },
  },
  fetch: () => new Response("Not found", { status: 404 }),
});

startGateway();
access.startShareProxy();
// Hosts with a DNS record answer with Palka's gate page even with nothing shared.
void tunnel.syncNamed().catch(() => {});
// A share ends on its own once its time is up.
setInterval(() => {
  for (const id of access.expired()) void tunnel.unshare(id, "expired");
}, 30_000);
updater.startChecks();
updater.startLaterWatch(activeApps);

const shutdown = () => {
  tunnel.killAllTunnels();
  procs.killAll();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
if (platform.id !== "win32") process.on("SIGHUP", shutdown);

console.log(`Palka → http://localhost:${server.port}`);

// Apps that start with the daemon wait for the login shell's PATH (a few seconds at most),
// so a Node from nvm is found even when launchd started the daemon.
shellenv.init();
await shellenv.refresh();
for (const app of listApps().filter((a) => a.autostart)) {
  procs.start(app).catch((err) => console.error(`Autostart "${app.name}" failed: ${err.message}`));
}
