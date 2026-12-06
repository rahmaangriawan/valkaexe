/**
 * Shared i18n core, used by the server and the web UI.
 *
 * - Server code throws `LamError(code, params)`; its `.message` is English (logs, console).
 *   The API returns `{ error, code, params }`, and the UI translates `code` for the viewer.
 * - Stored messages (deploy history, warnings, share errors) are `Msg` objects, not sentences,
 *   so they render in whatever language the viewer picks later.
 * - UI strings use English text as the key: `t("Deploy now")`; other locales map English → their text.
 */

export type Locale = "en" | "id";
export const LOCALES: Locale[] = ["en", "id"];

export type Param = string | number | Msg;
export type Params = Record<string, Param>;
export interface Msg {
  code: string;
  params?: Params;
}

/** Server message catalog: code → text per locale. English is required; others fall back to it. */
export type Catalog = Record<string, { en: string } & Partial<Record<Exclude<Locale, "en">, string>>>;

const catalogs: Catalog[] = [];
export function registerCatalog(c: Catalog) {
  catalogs.push(c);
}

function lookup(code: string, locale: Locale): string | undefined {
  for (let i = catalogs.length - 1; i >= 0; i--) {
    const entry = catalogs[i]![code];
    if (entry) return entry[locale] ?? entry.en;
  }
}

/** Replaces `{name}` placeholders; nested `Msg` params are translated too. */
export function interpolate(text: string, params: Params | undefined, locale: Locale): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => {
    const v = params[key];
    if (v === undefined) return whole;
    return typeof v === "object" ? formatMsg(v, locale) : String(v);
  });
}

export function formatMsg(m: Msg | string | undefined | null, locale: Locale): string {
  if (m == null) return "";
  if (typeof m === "string") return m; // legacy history entries stored plain text
  if (m.code === "raw") return String(m.params?.text ?? "");
  const text = lookup(m.code, locale);
  return text === undefined ? m.code : interpolate(text, m.params, locale);
}

export class LamError extends Error {
  constructor(
    public code: string,
    public params?: Params,
  ) {
    super(formatMsg({ code, params }, "en"));
  }
  get msg(): Msg {
    return { code: this.code, params: this.params };
  }
}

/** Any thrown value as a `Msg`: coded errors keep their code, others pass through as raw text. */
export function toMsg(err: unknown): Msg {
  if (err instanceof LamError) return err.msg;
  const text = String((err as any)?.message ?? err).replace(/^Error:\s*/, "");
  return { code: "raw", params: { text } };
}

/** Picks a supported locale from a list like navigator.languages or Accept-Language. */
export function pickLocale(prefs: readonly string[] | string | null | undefined): Locale {
  const list = typeof prefs === "string" ? prefs.split(",").map((s) => s.split(";")[0]!.trim()) : (prefs ?? []);
  for (const p of list) {
    const base = p.toLowerCase().split("-")[0] as Locale;
    if (LOCALES.includes(base)) return base;
  }
  return "en";
}
