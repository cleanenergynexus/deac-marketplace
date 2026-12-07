import "server-only";
import { Prisma } from "@prisma/client";
import { db } from "./db";
import { sendEmail } from "./email";
import { assertNever } from "./tasks";
import { NDA_KIND_LABEL, checkExpiry, ndaExpiry, noticeFor, noticeKey, noticeText, renewal, type NdaRef, type Renewal } from "./nda";

const appUrl = () => process.env.PUBLIC_APP_URL || "https://marketplace.deacna.com";
export const RENEWALS_PATH = "/admin/lois#renewals";

/** One signed NDA with its renewal date, whichever record it lives on. */
export type NdaRow = {
  ref: NdaRef;
  who: string;
  company: string | null;
  href: string | null;
  listing: { id: string; code: string } | null;
  signedAt: Date;
  expiresAt: Date; // the renewal date that applies
  overridden: boolean; // the team set the renewal date
  renewal: Renewal;
  investorId: string | null;
  contactId: string | null;
  developerId: string | null;
};

/**
 * Every NDA in force, soonest renewal first: confirmed listing NDAs, master NDAs on file, and signed NDAs with
 * developer contacts or referral agents. Declined / removed listing NDAs and unticked master NDAs drop out.
 */
export async function listNdas(now = new Date()): Promise<NdaRow[]> {
  const [steps, masters, docs] = await Promise.all([
    db.dealStep.findMany({ where: { step: "NDA", status: "APPROVED" }, select: { id: true, signedAt: true, createdAt: true, expiresAt: true, investor: { select: { id: true, name: true, firm: true } }, project: { select: { id: true, code: true } } } }),
    db.investor.findMany({ where: { ndaSignedAt: { not: null } }, select: { id: true, name: true, firm: true, ndaSignedAt: true, ndaExpiresAt: true } }),
    db.signatureRequest.findMany({
      where: { kind: "NDA", status: "SIGNED", isTemplate: false, signerType: { in: ["CONTACT", "AGENT"] }, signedAt: { not: null } },
      select: { id: true, title: true, signedAt: true, expiresAt: true, signerName: true, signerCompany: true, contactId: true, agentId: true, contact: { select: { developerId: true } }, project: { select: { id: true, code: true } } },
    }),
  ]);
  const row = (r: Omit<NdaRow, "expiresAt" | "overridden" | "renewal"> & { override: Date | null }): NdaRow => {
    const expiresAt = ndaExpiry({ signedAt: r.signedAt, expiresAt: r.override });
    const { override, ...rest } = r;
    return { ...rest, expiresAt, overridden: !!override, renewal: renewal(expiresAt, now) };
  };
  const rows = [
    ...steps.map((s) => row({
      ref: { kind: "LISTING", id: s.id }, who: s.investor.name, company: s.investor.firm, href: `/admin/investors/${s.investor.id}`, listing: s.project,
      signedAt: s.signedAt ?? s.createdAt, override: s.expiresAt, investorId: s.investor.id, contactId: null, developerId: null,
    })),
    ...masters.map((i) => row({
      ref: { kind: "MASTER", id: i.id }, who: i.name, company: i.firm, href: `/admin/investors/${i.id}`, listing: null,
      signedAt: i.ndaSignedAt!, override: i.ndaExpiresAt, investorId: i.id, contactId: null, developerId: null,
    })),
    ...docs.map((d) => row({
      ref: { kind: "DOC", id: d.id }, who: d.signerName ?? d.title, company: d.signerCompany,
      href: d.contactId ? `/admin/developers/contacts/${d.contactId}` : `/admin/signatures/${d.id}`, listing: d.project,
      signedAt: d.signedAt!, override: d.expiresAt, investorId: null, contactId: d.contactId, developerId: d.contact?.developerId ?? null,
    })),
  ];
  return rows.sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime());
}

/** NDAs due for renewal within the notice window or past their date (the dashboard alert). */
export async function ndasNeedingRenewal(now = new Date()) {
  return (await listNdas(now)).filter((r) => r.renewal.phase !== "ACTIVE");
}

/**
 * Sets (or clears, with a blank date) the team's renewal date on one NDA and notes it on the record.
 * The only writer of the renewal-date overrides besides a new signature, which clears them.
 */
export async function setNdaExpiry(ref: NdaRef, raw: unknown, by: string): Promise<{ error?: string }> {
  const current = (await listNdas()).find((r) => r.ref.kind === ref.kind && r.ref.id === ref.id);
  if (!current) return { error: "That NDA is no longer on file." };
  const checked = checkExpiry(current.signedAt, raw);
  if (!checked.ok) return { error: checked.error };
  const { expiresAt } = checked;
  switch (ref.kind) {
    case "LISTING": await db.dealStep.update({ where: { id: ref.id }, data: { expiresAt } }); break;
    case "MASTER": await db.investor.update({ where: { id: ref.id }, data: { ndaExpiresAt: expiresAt } }); break;
    case "DOC": await db.signatureRequest.update({ where: { id: ref.id }, data: { expiresAt } }); break;
    default: return assertNever(ref.kind);
  }
  const on = ndaExpiry({ signedAt: current.signedAt, expiresAt }).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const body = `${NDA_KIND_LABEL[ref.kind]}${current.listing ? ` for ${current.listing.code}` : ""}: renewal date ${expiresAt ? "set to" : "back to the default,"} ${on} by ${by}.`;
  await db.activity.create({ data: { kind: "SYSTEM", by, body, investorId: current.investorId, contactId: current.contactId, developerId: current.developerId, projectId: current.listing?.id ?? null } });
  return {};
}

/**
 * Sends the renewal notices that are owed: for each NDA in DUE_SOON or EXPIRED, one unassigned task (Admins see
 * those) on the investor / contact record, due on the renewal date, plus an email to the Admin-level team.
 * Safe to run any number of times and at the same time: the NdaNotice row (unique key) and the task are created in
 * one transaction, so a notice that already went out makes the transaction fail and nothing is sent twice.
 * Runs from the daily cron and after the admin dashboard loads.
 */
export async function checkNdaRenewals(now = new Date()) {
  const due = (await ndasNeedingRenewal(now)).flatMap((r) => {
    const notice = noticeFor(r.renewal);
    return notice ? [{ r, notice, key: noticeKey(r.ref, r.expiresAt, notice) }] : [];
  });
  if (!due.length) return { sent: 0 };
  const sentKeys = new Set((await db.ndaNotice.findMany({ where: { key: { in: due.map((d) => d.key) } }, select: { key: true } })).map((n) => n.key));
  let sent = 0;
  let team: string[] | null = null;
  for (const { r, notice, key } of due) {
    if (sentKeys.has(key)) continue;
    const text = noticeText({ notice, label: NDA_KIND_LABEL[r.ref.kind], who: r.company ? `${r.who} (${r.company})` : r.who, listing: r.listing?.code ?? null, signedAt: r.signedAt, expiresAt: r.expiresAt });
    try {
      await db.$transaction(async (tx) => {
        const task = await tx.activity.create({
          data: { kind: "TASK", subject: text.subject, body: `${text.body}\n\nNDA renewals: ${RENEWALS_PATH}`, by: "NDA Renewals", dueAt: r.expiresAt, priority: notice === "EXPIRED" ? "HIGH" : "MEDIUM", investorId: r.investorId, contactId: r.contactId, developerId: r.developerId, projectId: r.listing?.id ?? null },
        });
        await tx.ndaNotice.create({ data: { key, taskId: task.id } });
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") continue; // sent by a run alongside this one
      throw e;
    }
    sent++;
    team ??= (await db.user.findMany({ where: { role: "ADMIN", staffLevel: "ADMIN" }, select: { email: true } })).map((u) => u.email);
    for (const to of team) await sendEmail({ to, subject: text.subject, text: `${text.body}\n\n${appUrl()}${RENEWALS_PATH}\n\n— DEAC Marketplace` });
  }
  return { sent };
}

/** checkNdaRenewals for after a page is sent: logs instead of throwing. */
export async function checkNdaRenewalsQuietly() {
  try { await checkNdaRenewals(); } catch (e) { console.error("[nda] renewal check failed", e); }
}
