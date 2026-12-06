import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gatePage } from "./gatepage";
import { servable } from "./publicfiles";
import type { AppConfig } from "./registry";
import { formatMsg, pickLocale, type Params } from "../shared/i18n";
import type { MsgCode } from "../shared/messages";

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const MAX_PAGES = 40;

/** Top-level pages a visitor could open: `x.html` and folders with an index.html. */
function pages(root: string): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (e.isFile() && e.name.endsWith(".html") && e.name !== "index.html" && servable(root, e.name, false)) {
      out.push("/" + e.name.slice(0, -5));
    } else if (
      e.isDirectory() &&
      servable(root, e.name, true) &&
      existsSync(join(root, e.name, "index.html")) &&
      servable(root, `${e.name}/index.html`, false)
    ) {
      out.push(`/${e.name}/`);
    }
  }
  return out.sort((a, b) => a.localeCompare(b)).slice(0, MAX_PAGES);
}

/**
 * Only the *.localhost gateway sets this, and the share proxy strips it, so a
 * visitor on a public link always gets the neutral page with no file list.
 */
const isLocal = (req: Request) => /\.localhost(:\d+)?$/i.test(req.headers.get("x-forwarded-host") ?? "");

/** A static site's 404: neutral for visitors, with the site's pages for the owner. */
export function staticNotFound(req: Request, app: AppConfig, pathname: string): Response {
  const locale = pickLocale(req.headers.get("accept-language"));
  const t = (code: MsgCode, params?: Params) => formatMsg({ code, params }, locale);
  const root = app.path;
  const hasHome = existsSync(join(root, "index.html"));
  const atRoot = pathname === "/" || pathname === "";
  const home = hasHome && !atRoot ? `<a class="btn" href="/">${t("static.home")}</a>` : "";

  let body: string;
  let local: { href: string; label: string } | undefined;
  if (isLocal(req)) {
    const name = escape(app.name);
    const lead = atRoot
      ? t("static.noIndex", { name })
      : t("static.missing", { path: escape(pathname) });
    const list = pages(root);
    const links = list.length
      ? `<p class="small">${t("static.pages")}</p><ul class="pages">${list
          .map((p) => `<li><a href="${encodeURI(p)}">${escape(p)}</a></li>`)
          .join("")}</ul>`
      : `<p class="small">${t("static.noPages")}</p>`;
    const hint = hasHome ? "" : `<p class="small">${t("static.addIndex")}</p>`;
    body = `<p>${lead}</p>${links}${hint}${home}`;
    const dashboard = `http://localhost:${Number(process.env.PALKA_PORT) || 7777}`;
    local = { href: dashboard, label: "Palka" };
  } else {
    body = `<p>${t("static.notFoundBody")}</p>${home}`;
  }

  return new Response(gatePage({ locale, kind: "unknown", title: t("static.notFound"), body, local }), {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
