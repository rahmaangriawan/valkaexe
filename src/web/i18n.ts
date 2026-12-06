/**
 * UI translation. English text is the key: `t("Deploy now")`, `t("{n} files", { n })`.
 * Other locales map English → their text (see ./locales); a key missing from a locale
 * file is a type error, so every string has a translation.
 */
import { createElement, Fragment, useSyncExternalStore, type ReactNode } from "react";
import { formatMsg, interpolate, pickLocale, type Locale, type Msg, type Params } from "../shared/i18n";
import "../shared/messages";
import { id } from "./locales/id";

export type { Locale, Msg };
export type Key = keyof typeof id;
export type LocalePref = "auto" | Locale;

const dictionaries: Record<Exclude<Locale, "en">, Record<Key, string>> = { id };

/** English singular forms, used when `n` is 1. Indonesian has no plural forms. */
const ONE: Partial<Record<Key, string>> = {
  "Import {n} apps": "Import {n} app",
  "{n} results": "{n} result",
  "{n} hours ago": "{n} hour ago",
  "{n} days ago": "{n} day ago",
  "Cancelled · {n} files had been uploaded": "Cancelled · {n} file had been uploaded",
  "{n} files": "{n} file",
  "{n} files not sent yet": "{n} file not sent yet",
  "The target folder already holds {n} items": "The target folder already holds {n} item",
  "{n} files skipped (.map, .DS_Store, dotfiles).": "{n} file skipped (.map, .DS_Store, dotfiles).",
  "Deploy {n} files": "Deploy {n} file",
  "{n} files in this folder": "{n} file in this folder",
  "{n} apps started": "{n} app started",
  "{n} apps stopped": "{n} app stopped",
  "{running} of {n} apps running": "{running} of {n} app running",
  "{n} apps imported": "{n} app imported",
};

const STORE_KEY = "lam.locale";

function readPref(): LocalePref {
  try {
    const v = localStorage.getItem(STORE_KEY);
    if (v === "en" || v === "id") return v;
  } catch {}
  return "auto";
}

let pref: LocalePref = readPref();
let locale: Locale = resolve(pref);
const listeners = new Set<() => void>();
document.documentElement.lang = locale;

function resolve(p: LocalePref): Locale {
  return p === "auto" ? pickLocale(navigator.languages?.length ? navigator.languages : [navigator.language]) : p;
}

export const getLocale = () => locale;
export const getLocalePref = () => pref;

export function setLocalePref(next: LocalePref) {
  pref = next;
  try {
    if (next === "auto") localStorage.removeItem(STORE_KEY);
    else localStorage.setItem(STORE_KEY, next);
  } catch {}
  const resolved = resolve(next);
  if (resolved === locale) return;
  locale = resolved;
  document.documentElement.lang = locale;
  listeners.forEach((l) => l());
}

window.addEventListener("languagechange", () => pref === "auto" && setLocalePref("auto"));

/** Re-renders the caller when the locale changes. Use once at the root. */
export function useLocale(): Locale {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => locale,
  );
}

function text(key: Key, params?: Params): string {
  if (locale === "en") return (params?.n === 1 && ONE[key]) || key;
  return dictionaries[locale][key] ?? key;
}

export function t(key: Key, params?: Params): string {
  return interpolate(text(key, params), params, locale);
}

/** Like t(), but placeholders can be React nodes: tx("Run {cmd} first", { cmd: <code>…</code> }). */
export function tx(key: Key, parts: Record<string, ReactNode>): ReactNode {
  const out: ReactNode[] = [];
  const src = text(key, typeof parts.n === "number" ? { n: parts.n } : undefined);
  let last = 0;
  for (const m of src.matchAll(/\{(\w+)\}/g)) {
    out.push(src.slice(last, m.index));
    const v = parts[m[1]!];
    out.push(createElement(Fragment, { key: m.index }, v === undefined ? m[0] : v));
    last = m.index! + m[0].length;
  }
  out.push(src.slice(last));
  return out;
}

/** Server message (error code, stored warning) in the viewer's locale. */
export const tm = (m: Msg | string | null | undefined) => formatMsg(m, locale);

/* ───────── locale-aware formatting ───────── */

const tag = () => (locale === "id" ? "id-ID" : "en-US");

export const fmtNum = (n: number, digits = 0) =>
  new Intl.NumberFormat(tag(), { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(n);

export const fmtDate = (d: Date, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(tag(), opts).format(d);
