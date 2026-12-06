/**
 * An announcement carried by latest.json: a short notice the dashboard shows as a
 * banner (a new plugin, a heads-up before a breaking change). It is part of the
 * signed manifest, so only a release key holder can publish one, and it reaches
 * users through the same single GET of latest.json the update check already does.
 *
 *   "announcement": { "id": "plugins-2027", "title": "…", "body": "…",
 *                     "url": "https://palka.dwindi.com/…", "expires": "2027-01-31" }
 *
 * `id` identifies it: a dismissed id stays hidden, a new id shows again.
 * Shared by the daemon (src/server/updater.ts) and scripts/release.ts.
 */
export interface Announcement {
  id: string;
  title: string;
  body?: string;
  /** https only; opened in the browser. */
  url?: string;
  /** ISO date or date-time; hidden from then on. A bare date ends at the start of that day (UTC). */
  expires?: string;
}

const LIMITS = { title: 120, body: 500, url: 500 };

/** Checks an announcement as found in a manifest. Throws (in English) with what is wrong. */
export function validateAnnouncement(raw: unknown): Announcement {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("announcement must be an object.");
  const a = raw as Record<string, unknown>;
  const text = (key: "title" | "body", required: boolean) => {
    const v = a[key];
    if (v === undefined && !required) return undefined;
    if (typeof v !== "string" || !v.trim()) throw new Error(`announcement.${key} must be a non-empty string.`);
    if (v.length > LIMITS[key]) throw new Error(`announcement.${key} is longer than ${LIMITS[key]} characters.`);
    return v.trim();
  };
  if (typeof a.id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(a.id)) {
    throw new Error("announcement.id must be 1 to 64 letters, digits, dots, dashes or underscores.");
  }
  const out: Announcement = { id: a.id, title: text("title", true)! };
  const body = text("body", false);
  if (body) out.body = body;
  if (a.url !== undefined) {
    let url: URL | null = null;
    try {
      url = typeof a.url === "string" && a.url.length <= LIMITS.url ? new URL(a.url) : null;
    } catch {}
    if (!url || url.protocol !== "https:" || url.username || url.password) throw new Error("announcement.url must be an https:// address.");
    out.url = url.toString();
  }
  if (a.expires !== undefined) {
    if (typeof a.expires !== "string" || Number.isNaN(Date.parse(a.expires))) throw new Error("announcement.expires must be an ISO date.");
    out.expires = a.expires;
  }
  return out;
}

/** The announcement when it is valid, otherwise null: a bad one is dropped, the rest of the manifest still counts. */
export function parseAnnouncement(raw: unknown): Announcement | null {
  if (raw === undefined || raw === null) return null;
  try {
    return validateAnnouncement(raw);
  } catch {
    return null;
  }
}

export const announcementActive = (a: Announcement, now = Date.now()) => !a.expires || Date.parse(a.expires) > now;
