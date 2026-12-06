import { connect } from "node:net";
import { gatePage, type GateKind } from "./gatepage";
import { getApp, type AppConfig } from "./registry";
import { appendLog } from "./procs";
import { formatMsg, pickLocale, type Locale, type Params } from "../shared/i18n";
import { type MsgCode } from "../shared/messages";

/**
 * Local gateway: http://<app-id>.localhost:<GATEWAY_PORT> proxies to the app's
 * port. Browsers resolve *.localhost to loopback on their own, so there is
 * nothing to configure, and every app gets its own origin (cookies and
 * localStorage no longer leak between apps the way they do across
 * localhost ports).
 */

export const GATEWAY_PORT =
  Number(process.env.PALKA_GATEWAY_PORT) || (Number(process.env.PALKA_PORT) || 7777) + 1;

export interface SocketData {
  target: string;
  protocols: string[];
  upstream?: WebSocket;
  queue: (string | Buffer)[];
}

let listening = false;

const forwardWs = (upstream: WebSocket, message: string | Buffer) =>
  upstream.send(typeof message === "string" ? message : new Uint8Array(message));

export function localUrl(id: string): string | null {
  return listening ? `http://${id}.localhost:${GATEWAY_PORT}` : null;
}

/** Dev servers bind either IPv4 or IPv6 loopback; remember which one answered. */
const hosts = new Map<number, string>();

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export async function upstreamAuthority(port: number): Promise<string | undefined> {
  const known = hosts.get(port);
  if (known) return known;
  for (const [host, authority] of [
    ["127.0.0.1", "127.0.0.1"],
    ["::1", "[::1]"],
  ] as const) {
    if (await canConnect(host, port)) {
      hosts.set(port, authority);
      return authority;
    }
  }
}

function page(req: Request, status: number, kind: GateKind, title: [MsgCode, Params?], detail: MsgCode): Response {
  const locale: Locale = pickLocale(req.headers.get("accept-language"));
  const text = (code: MsgCode, params?: Params) => formatMsg({ code, params }, locale);
  const dashboard = `http://localhost:${Number(process.env.PALKA_PORT) || 7777}`;
  const body = `<p>${text(detail, title[1])}</p><a class="btn" href="${dashboard}">${text("gateway.open")}</a>`;
  return new Response(gatePage({ locale, kind, title: text(...title), body, local: { href: dashboard, label: "Palka" } }), {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export const isUpgrade = (req: Request) => req.headers.get("upgrade")?.toLowerCase() === "websocket";

/** Hands a WebSocket upgrade to wsHandlers, which bridge it to `target`. */
export function upgrade(req: Request, server: import("bun").Server<SocketData>, target: string): Response | undefined {
  const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const upgraded = server.upgrade(req, {
    data: { target, protocols, queue: [] } satisfies SocketData,
    headers: protocols.length ? { "Sec-WebSocket-Protocol": protocols[0]! } : undefined,
  });
  return upgraded ? undefined : new Response("Upgrade failed", { status: 400 });
}

/** Sends `req` on to `target` with `headers`; throws when the app does not answer. */
export async function forward(req: Request, target: string, headers: Headers): Promise<Response> {
  const res = await fetch(target, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
    redirect: "manual",
    signal: req.signal,
  });
  // fetch already decoded the body, so these no longer describe it.
  const out = new Headers(res.headers);
  out.delete("content-encoding");
  out.delete("content-length");
  out.delete("transfer-encoding");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
}

/** Called when an app stopped answering, so the next request probes IPv4/IPv6 again. */
export const forgetUpstream = (port: number) => hosts.delete(port);

export const wsHandlers: import("bun").WebSocketHandler<SocketData> = {
  open(ws) {
    const data = ws.data;
    const upstream = new WebSocket(data.target, data.protocols);
    upstream.binaryType = "arraybuffer";
    data.upstream = upstream;
    upstream.onopen = () => {
      for (const message of data.queue) forwardWs(upstream, message);
      data.queue = [];
    };
    upstream.onmessage = (event) => void ws.send(event.data);
    upstream.onclose = () => ws.close();
    upstream.onerror = () => ws.close();
  },
  message(ws, message) {
    const { upstream, queue } = ws.data;
    if (upstream?.readyState === WebSocket.OPEN) forwardWs(upstream, message);
    else queue.push(message);
  },
  close(ws) {
    ws.data.upstream?.close();
  },
};

/** Bodies of host-check rejections: Vite, webpack-dev-server, Django, Rails, hand-written servers. */
const HOST_REJECT = /\bhost\b|allowedHosts|ALLOWED_HOSTS|DisallowedHost/i;
const logged = new Set<string>();

/**
 * True when the app turned the request away because of its Host header: a 421,
 * or a 400/403 whose short body talks about the host. Only page loads are
 * swapped for an explanation; fetches from the page keep the app's response.
 */
async function hostRejected(req: Request, res: Response): Promise<boolean> {
  const nav = req.headers.get("sec-fetch-dest") === "document" || (req.headers.get("accept") ?? "").includes("text/html");
  if (!nav || req.method !== "GET") return false;
  if (res.status === 421) return true;
  if (res.status !== 400 && res.status !== 403) return false;
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > 64_000) return false;
  try {
    return HOST_REJECT.test((await res.clone().text()).slice(0, 4000));
  } catch {
    return false;
  }
}

function hostBlockedPage(req: Request, app: AppConfig, host: string, status: number): Response {
  const locale: Locale = pickLocale(req.headers.get("accept-language"));
  const p = { name: escape(app.name), host: escape(host), port: app.port, status };
  const text = (code: MsgCode) => formatMsg({ code, params: p }, locale);
  const direct = `http://localhost:${app.port}${new URL(req.url).pathname}`;
  const body = `<p>${text("gateway.hostBlockedBody")}</p><a class="btn" href="${escape(direct)}">${text("gateway.hostBlockedOpen")}</a>`;
  const dashboard = `http://localhost:${Number(process.env.PALKA_PORT) || 7777}`;
  return new Response(gatePage({ locale, kind: "lock", title: text("gateway.hostBlocked"), body, local: { href: dashboard, label: "Palka" } }), {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export function startGateway() {
  try {
    Bun.serve<SocketData>({
      port: GATEWAY_PORT,
      hostname: "127.0.0.1",
      idleTimeout: 0, // dev servers hold SSE/HMR connections open
      async fetch(req, server) {
        const host = (req.headers.get("host") ?? "").toLowerCase();
        const id = host.match(/^([a-z0-9-]+)\.localhost(:\d+)?$/)?.[1];
        const app = id ? getApp(id) : undefined;
        if (!app) {
          return page(req, 404, "unknown", ["gateway.unknown", { host: escape(host) }], "gateway.unknownBody");
        }
        const authority = await upstreamAuthority(app.port);
        if (!authority) {
          return page(req, 502, "off", ["gateway.down", { name: escape(app.name) }], "gateway.downBody");
        }
        const url = new URL(req.url);
        const path = url.pathname + url.search;

        if (isUpgrade(req)) return upgrade(req, server, `ws://${authority}:${app.port}${path}`);

        const headers = new Headers(req.headers);
        headers.set("x-forwarded-host", host);
        try {
          const res = await forward(req, `http://${authority}:${app.port}${path}`, headers);
          if (!(await hostRejected(req, res))) return res;
          const key = `${app.id}:${app.port}`;
          if (!logged.has(key)) {
            logged.add(key);
            const msg = { code: "gateway.hostBlockedLog", params: { host, status: res.status, port: app.port } };
            appendLog(app.id, `[manager] ${formatMsg(msg, "en")}`);
          }
          void res.body?.cancel().catch(() => {});
          return hostBlockedPage(req, app, host, res.status);
        } catch {
          hosts.delete(app.port);
          return page(req, 502, "down", ["gateway.noResponse", { name: escape(app.name) }], "gateway.noResponseBody");
        }
      },
      websocket: wsHandlers,
    });
    listening = true;
  } catch (err: any) {
    console.error(`Gateway *.localhost is off (port ${GATEWAY_PORT}): ${err.message}`);
  }
}
