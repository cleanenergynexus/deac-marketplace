// NDA terms and renewals (pure). Every signed NDA has a renewal date: NDA_TERM_YEARS after it was signed unless the
// team set another one. The team is told RENEWAL_NOTICE_DAYS ahead and again on the date. An expired NDA only
// raises alerts: access stays as it is until the team changes it.
//
// Renewal phase, derived from the renewal date E and the clock (never stored):
//   ACTIVE    now < E - RENEWAL_NOTICE_DAYS
//   DUE_SOON  E - RENEWAL_NOTICE_DAYS <= now < E   → notice DUE_SOON (once per NDA and E)
//   EXPIRED   E <= now                             → notice EXPIRED  (once per NDA and E)
// Events that move E: a new signature on the same NDA (resets the signed date and clears the override) and the team
// editing the renewal date. Both make a new E, so noticeKey changes and the notices start over.

import { assertNever } from "./tasks";

export const NDA_TERM_YEARS = 1;
export const RENEWAL_NOTICE_DAYS = 30;
const DAY = 86_400_000;

/** Where an NDA lives: a listing NDA step (DealStep), an investor's master NDA, or a signed document with a developer contact or agent. */
export const NDA_KINDS = ["LISTING", "MASTER", "DOC"] as const;
export type NdaKind = (typeof NDA_KINDS)[number];
export type NdaRef = { kind: NdaKind; id: string };

export const ndaRefString = (r: NdaRef) => `${r.kind}:${r.id}`;

export function parseNdaRef(v: unknown): NdaRef | null {
  const m = /^([A-Z]+):([\w-]+)$/.exec(String(v ?? ""));
  if (!m || !(NDA_KINDS as readonly string[]).includes(m[1])) return null;
  return { kind: m[1] as NdaKind, id: m[2] };
}

export const NDA_KIND_LABEL: Record<NdaKind, string> = { LISTING: "Listing NDA", MASTER: "Master NDA", DOC: "Signed NDA" };

/** The default renewal date: the same calendar day NDA_TERM_YEARS later (Feb 29 rolls to Mar 1). */
export function defaultExpiry(signedAt: Date): Date {
  const d = new Date(signedAt);
  d.setUTCFullYear(d.getUTCFullYear() + NDA_TERM_YEARS);
  return d;
}

/** The renewal date that applies: the team's override, else the default. */
export const ndaExpiry = (t: { signedAt: Date; expiresAt: Date | null }) => t.expiresAt ?? defaultExpiry(t.signedAt);

export type Renewal = { phase: "ACTIVE"; daysLeft: number } | { phase: "DUE_SOON"; daysLeft: number } | { phase: "EXPIRED"; daysOver: number };
export type RenewalPhase = Renewal["phase"];

export function renewal(expiresAt: Date, now = new Date()): Renewal {
  const ms = expiresAt.getTime() - now.getTime();
  if (ms <= 0) return { phase: "EXPIRED", daysOver: Math.floor((now.getTime() - expiresAt.getTime()) / DAY) };
  const daysLeft = Math.ceil(ms / DAY);
  return daysLeft <= RENEWAL_NOTICE_DAYS ? { phase: "DUE_SOON", daysLeft } : { phase: "ACTIVE", daysLeft };
}

export function renewalLabel(r: Renewal): string {
  switch (r.phase) {
    case "ACTIVE": return "Active";
    case "DUE_SOON": return r.daysLeft === 1 ? "Renew by tomorrow" : `Renew in ${r.daysLeft} days`;
    case "EXPIRED": return r.daysOver === 0 ? "Expired today" : `Expired ${r.daysOver} day${r.daysOver === 1 ? "" : "s"} ago`;
    default: return assertNever(r);
  }
}

export function renewalTone(r: Renewal): "green" | "amber" | "red" {
  switch (r.phase) {
    case "ACTIVE": return "green";
    case "DUE_SOON": return "amber";
    case "EXPIRED": return "red";
    default: return assertNever(r);
  }
}

/** The notice an NDA is owed in its phase (ACTIVE owes none). */
export function noticeFor(r: Renewal): "DUE_SOON" | "EXPIRED" | null {
  switch (r.phase) {
    case "ACTIVE": return null;
    case "DUE_SOON": return "DUE_SOON";
    case "EXPIRED": return "EXPIRED";
    default: return assertNever(r);
  }
}

/** Unique per NDA, renewal date and notice, so each is sent once and a new renewal date starts over. */
export const noticeKey = (ref: NdaRef, expiresAt: Date, notice: "DUE_SOON" | "EXPIRED") => `${ndaRefString(ref)}:${dayString(expiresAt)}:${notice}`;

/** YYYY-MM-DD (UTC) for date inputs and keys. */
export const dayString = (d: Date) => d.toISOString().slice(0, 10);

/** A date input's YYYY-MM-DD as noon UTC (so it shows as that day in any US timezone), or null when blank or invalid. */
export function parseDay(v: unknown): Date | null {
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T12:00:00Z`);
  return Number.isNaN(d.getTime()) || dayString(d) !== s ? null : d;
}

/**
 * The master NDA fields to write when the team saves an investor's "Master NDA signed on" date: blank takes the
 * master NDA off (and its renewal date); the same day changes nothing; another day is a new signing, so the renewal
 * date goes back to the default.
 */
export function masterNdaChange(before: Date | null, typed: Date | null): { ndaSignedAt?: Date | null; ndaExpiresAt?: null; ndaSigned?: false } {
  // ndaSigned is the deprecated flag (see schema): cleared too so the backfill never brings the master NDA back.
  if (!typed) return before ? { ndaSignedAt: null, ndaExpiresAt: null, ndaSigned: false } : {};
  if (before && dayString(before) === dayString(typed)) return {};
  return { ndaSignedAt: typed, ndaExpiresAt: null };
}

/** Checks a renewal date the team typed: blank = back to the default; otherwise after the signed date. */
export function checkExpiry(signedAt: Date, raw: unknown): { ok: true; expiresAt: Date | null } | { ok: false; error: string } {
  if (String(raw ?? "").trim() === "") return { ok: true, expiresAt: null };
  const d = parseDay(raw);
  if (!d) return { ok: false, error: "Enter the renewal date as a date." };
  if (d.getTime() <= signedAt.getTime()) return { ok: false, error: "The renewal date must be after the date the NDA was signed." };
  return { ok: true, expiresAt: dayString(d) === dayString(defaultExpiry(signedAt)) ? null : d };
}

export function noticeText(o: { notice: "DUE_SOON" | "EXPIRED"; label: string; who: string; listing: string | null; signedAt: Date; expiresAt: Date }) {
  const what = `${o.label} with ${o.who}${o.listing ? ` (${o.listing})` : ""}`;
  const on = fmt(o.expiresAt);
  return o.notice === "DUE_SOON"
    ? { subject: `NDA renewal due ${on}: ${o.who}${o.listing ? ` · ${o.listing}` : ""}`, body: `The ${what}, signed ${fmt(o.signedAt)}, needs to be renewed by ${on}. Send a new NDA for signature, or set a new renewal date once it's renewed.` }
    : { subject: `NDA expired ${on}: ${o.who}${o.listing ? ` · ${o.listing}` : ""}`, body: `The ${what}, signed ${fmt(o.signedAt)}, reached its renewal date on ${on}. Their marketplace access has not changed: renew the NDA, set a new renewal date, or change their access.` };
}

const fmt = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
