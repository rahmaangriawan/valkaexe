import type { Locale } from "../shared/i18n";

/**
 * The page a visitor sees when Palka stands between them and an app: a share
 * that is private, needs a password, has ended or was revoked, or an app that
 * is not answering. One card frame for every state.
 *
 * Neutral on purpose: the page is about the project and its sender, not Palka,
 * which only shows small in the footer. Self-contained (inline CSS, SVG and a
 * few lines of script, no external requests), follows the system's light/dark.
 *
 * `brand` is where Pro's custom look plugs in later (studio name/logo, button
 * accent, contact in the footer). Nothing passes it yet.
 */

export type GateKind = "lock" | "key" | "clock" | "revoked" | "off" | "down" | "unknown";

const svg = (paths: string, size = 22) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

const ICONS: Record<GateKind, string> = {
  lock: `<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>`,
  key: `<circle cx="8" cy="15" r="4"/><path d="M11 12l8.5-8.5"/><path d="M16.5 6.5l2.5 2.5"/><path d="M14.5 8.5l2 2"/>`,
  clock: `<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>`,
  revoked: `<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>`,
  off: `<path d="M12 3.5v8"/><path d="M7 6.5a7.5 7.5 0 1 0 10 0"/>`,
  down: `<path d="M12 3.5v8"/><path d="M7 6.5a7.5 7.5 0 1 0 10 0"/>`,
  unknown: `<circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .9-1 1.6v.4"/><path d="M12 16.6v.3"/>`,
};

export const EYE = svg(`<path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z"/><circle cx="12" cy="12" r="2.75"/>`, 18);
export const EYE_OFF = svg(
  `<path d="M3 3l18 18"/><path d="M10.6 6.1A9.6 9.6 0 0 1 12 6c5.5 0 9 6 9 6a15.6 15.6 0 0 1-3.1 3.7"/><path d="M6.6 6.6C4.3 8.1 3 12 3 12s3.5 6 9 6a9 9 0 0 0 4.4-1.1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>`,
  18,
);
export const ALERT = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5"/><path d="M12 16.2v.3"/></svg>`;

const MARK = `<svg viewBox="12 12 76 76" width="14" height="14" aria-hidden="true"><rect x="12" y="12" width="76" height="76" rx="22" fill="#C5F04A"/><path d="M37 30L61 21Q65 20 65 26V76Q65 80 61 78L37 69Z" fill="#11150A"/><circle cx="55" cy="50" r="3" fill="#C5F04A"/></svg>`;

/** A plain neutral lock as the tab icon: the page should not look like Palka's. */
const FAVICON = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#6B6B66" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/></svg>`,
)}`;

const CSS = `
:root{--bg:#F4F4F1;--card:#FFFFFF;--border:#E4E4DF;--text:#161615;--muted:#5F5F5A;--footer:#6B6B66;--icon-bg:#F1F1EC;--icon-fg:#161615;
--field:#FFFFFF;--field-border:#D3D3CD;--btn-bg:#161615;--btn-text:#FFFFFF;--err:#B42318;--ring:rgba(22,22,21,.08);--err-ring:rgba(180,35,24,.10);
--shadow:0 1px 2px rgba(20,20,19,.04),0 16px 40px -16px rgba(20,20,19,.16);color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#0E0E0D;--card:#171716;--border:#2A2A27;--text:#EDEDE9;--muted:#A6A6A0;--footer:#8E8E88;--icon-bg:#232321;--icon-fg:#EDEDE9;
--field:#121211;--field-border:#3A3A35;--btn-bg:#EDEDE9;--btn-text:#161615;--err:#F97066;--ring:rgba(237,237,233,.18);--err-ring:rgba(249,112,102,.18);
--shadow:none;color-scheme:dark}}
*{box-sizing:border-box}
html,body{margin:0}
body{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;padding:24px 16px;
background:var(--bg);color:var(--text);font-family:ui-sans-serif,-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Inter,Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.brand{display:flex;align-items:center;gap:10px;font-size:15px;font-weight:600;letter-spacing:-.01em}
.brand .logo{width:32px;height:32px;border-radius:9px;background:var(--accent,var(--btn-bg));color:#fff;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;letter-spacing:.02em;overflow:hidden}
.brand .logo img{width:100%;height:100%;object-fit:cover}
main{width:100%;max-width:400px;padding:36px;background:var(--card);border:1px solid var(--border);border-radius:16px;box-shadow:var(--shadow);display:flex;flex-direction:column;gap:20px}
@media (max-width:600px){main{padding:28px 24px}}
.ico{width:44px;height:44px;border-radius:12px;background:var(--icon-bg);color:var(--icon-fg);display:flex;align-items:center;justify-content:center}
.proj{display:flex;flex-direction:column;gap:4px}
.proj small{font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.proj b{font-size:15px;font-weight:600;overflow-wrap:anywhere}
.head{display:flex;flex-direction:column;gap:8px}
h1{margin:0;font-size:21px;line-height:1.3;font-weight:650;letter-spacing:-.015em}
p{margin:0;font-size:14.5px;line-height:1.55;color:var(--muted)}
form.pw{display:flex;flex-direction:column;gap:20px;margin:0}
.fld{display:flex;flex-direction:column;gap:8px}
label{font-size:13.5px;font-weight:600}
.wrap{position:relative}
input[type=password],input[type=text]{width:100%;height:44px;padding:0 48px 0 14px;border-radius:10px;border:1px solid var(--field-border);background:var(--field);color:var(--text);font:inherit;font-size:15px;outline:none;transition:box-shadow .15s,border-color .15s}
input:focus{box-shadow:0 0 0 3px var(--ring)}
input[aria-invalid=true]{border-color:var(--err);box-shadow:0 0 0 3px var(--err-ring)}
.eye{position:absolute;top:0;right:0;width:44px;height:44px;border:0;background:transparent;color:var(--muted);display:flex;align-items:center;justify-content:center;cursor:pointer;border-radius:10px}
.eye .off,.eye[aria-pressed=true] .on{display:none}.eye[aria-pressed=true] .off{display:block}
.err{display:flex;align-items:center;gap:6px;font-size:13.5px;line-height:1.4;color:var(--err)}
.err svg{flex:none}
.btn{height:44px;border-radius:10px;font:inherit;font-size:14.5px;font-weight:600;cursor:pointer;border:0;background:var(--accent,var(--btn-bg));color:var(--accent-text,var(--btn-text));
display:flex;align-items:center;justify-content:center;padding:0 16px;text-decoration:none;transition:opacity .15s,background-color .15s}
.btn:hover{opacity:.9}
.btn.ghost:hover{opacity:1;background:var(--field)}
.btn.ghost{border:1px solid var(--field-border);background:transparent;color:var(--text)}
.btn:focus-visible,.eye:focus-visible,footer a:focus-visible{outline:2px solid var(--text);outline-offset:2px}
.small{font-size:13px}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;padding:1px 5px;border-radius:5px;background:var(--icon-bg);color:var(--text);overflow-wrap:anywhere}
.pages{list-style:none;margin:-8px 0 0;padding:0;border:1px solid var(--border);border-radius:10px;max-height:240px;overflow:auto}
.pages li+li{border-top:1px solid var(--border)}
.pages a{display:block;padding:10px 14px;font:13.5px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--text);text-decoration:none;overflow-wrap:anywhere}
.pages a:hover{background:var(--field)}.pages a:focus-visible{outline:2px solid var(--text);outline-offset:-2px}
footer{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:7px;font-size:12.5px;color:var(--footer)}
footer a{color:var(--footer);font-weight:600;text-decoration:none;display:inline-flex;align-items:center;gap:6px}
footer a:hover{text-decoration:underline}
`;

/** Pro (later): the sender's own look. Values are trusted settings, escaped by the caller. */
export interface GateBrand {
  name: string;
  /** A data: URI, stored and served locally. */
  logo?: string;
  /** CSS color for the main button and the icon. */
  accent?: string;
  /** mailto:/https://wa.me/ link for "Having trouble? Contact …". */
  contact?: string;
  /** Hide "Protected by Palka". */
  hidePalka?: boolean;
}

export interface GateText {
  protectedBy: string;
  trouble: string;
  contact: string;
}

export interface GatePage {
  locale: Locale;
  kind: GateKind;
  /** Plain text, already escaped. */
  title: string;
  /** HTML under the title: paragraphs, form, buttons. */
  body: string;
  /** Only once the visitor proved they hold the link. Escaped. */
  project?: string;
  /** "Preview" label above the project name. */
  projectLabel?: string;
  /** Visitor-facing footer (share): "Protected by Palka". */
  share?: { text: GateText };
  /** Local footer (gateway): a link to the dashboard. */
  local?: { href: string; label: string };
  /** Only once the visitor proved they hold the link (Pro). */
  brand?: GateBrand;
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");

function footer(p: GatePage): string {
  if (p.local) return `<footer><a href="${p.local.href}">${MARK}${p.local.label}</a></footer>`;
  if (!p.share) return "";
  const { text } = p.share;
  const b = p.brand;
  if (b?.contact) return `<footer>${text.trouble} <a href="${b.contact}" rel="noopener noreferrer">${text.contact} ${b.name}</a></footer>`;
  if (b?.hidePalka) return "";
  return `<footer><span>${text.protectedBy}</span><a href="https://palka.dwindi.com/?from=gate" target="_blank" rel="noopener noreferrer">${MARK}Palka</a></footer>`;
}

export function gatePage(p: GatePage): string {
  const b = p.brand;
  const vars = b?.accent ? `<style>:root{--accent:${b.accent};--accent-text:#fff}.ico{color:var(--accent)}</style>` : "";
  const brand = b
    ? `<div class="brand"><span class="logo">${b.logo ? `<img src="${b.logo}" alt="">` : initials(b.name)}</span><span>${b.name}</span></div>`
    : "";
  const project = p.project
    ? `<div class="proj"><small>${p.projectLabel ?? "Preview"}</small><b>${p.project}</b></div>`
    : "";
  return (
    `<!doctype html><html lang="${p.locale}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">` +
    `<link rel="icon" href="${FAVICON}"><title>${p.title}</title><style>${CSS}</style>${vars}</head>` +
    `<body>${brand}<main><div class="ico">${svg(ICONS[p.kind])}</div>${project}` +
    `<div class="head"><h1>${p.title}</h1></div>${p.body}</main>${footer(p)}</body></html>`
  );
}
