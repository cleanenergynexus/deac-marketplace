import "server-only";
import { db } from "./db";
import { sendEmail } from "./email";
import { touchInterest } from "./investor-crm-db";
import { atLeast, investorStage, stageRank, STAGE_INFO, type Stage, type StepStatus } from "./disclosure";

const OPEN = { in: ["PENDING", "APPROVED"] };

/**
 * Opens a listing up to `target` for an investor: confirms any pending NDA / LOI / diligence step at or below it and
 * records the target step as confirmed when it's missing. Never lowers access. Used when the team moves an Investor
 * CRM tile (e.g. to "NDA Signed"), so the board, the listing and the contact record stay in step.
 * Returns the new stage when access went up, otherwise null.
 */
export async function confirmListingAccess(investorId: string, projectId: string, target: Exclude<Stage, "TEASER">, by: string): Promise<Stage | null> {
  const [inv, loi, steps, p] = await Promise.all([
    db.investor.findUnique({ where: { id: investorId }, select: { name: true, email: true, ndaSignedAt: true } }),
    db.loi.findUnique({ where: { projectId_investorId: { projectId, investorId } } }),
    db.dealStep.findMany({ where: { projectId, investorId } }),
    db.project.findUnique({ where: { id: projectId }, select: { code: true, title: true } }),
  ]);
  if (!inv || !p) return null;
  const nda = steps.find((s) => s.step === "NDA");
  const dil = steps.find((s) => s.step === "DILIGENCE");
  const before = investorStage({ masterNda: !!inv.ndaSignedAt, nda: nda?.status as StepStatus, loi: loi?.status as StepStatus, diligence: dil?.status as StepStatus });
  const now = new Date();
  const want = (s: Stage) => stageRank(s) <= stageRank(target);
  const approveStep = async (step: "NDA" | "DILIGENCE", row: typeof nda) => {
    if (row?.status === "APPROVED") return;
    if (row) await db.dealStep.update({ where: { id: row.id }, data: { status: "APPROVED", reviewedAt: now } });
    else if (target === step) await db.dealStep.create({ data: { projectId, investorId, step, status: "APPROVED", reviewedAt: now, signerName: `Confirmed by ${by}` } });
  };
  if (want("NDA")) await approveStep("NDA", nda);
  if (want("LOI") && loi?.status !== "APPROVED") {
    if (loi) await db.loi.update({ where: { id: loi.id }, data: { status: "APPROVED", reviewedAt: now } });
    else if (target === "LOI") await db.loi.create({ data: { projectId, investorId, status: "APPROVED", reviewedAt: now } });
  }
  if (want("DILIGENCE")) await approveStep("DILIGENCE", dil);

  const after = atLeast(before, target) ? before : target;
  if (after === before) return null;
  await db.activity.create({ data: { investorId, projectId, kind: "SYSTEM", by, body: `Access to ${p.code} opened to ${STAGE_INFO[after].label} (Investor CRM stage).` } });
  await touchInterest(investorId, projectId, after === "DILIGENCE" ? "DILIGENCE" : after === "LOI" ? "LOI_APPROVED" : "NDA", by);
  const what = after === "NDA" ? "Your NDA has been confirmed. The confidential project details and NDA-level documents are now open, and you can submit a letter of interest." : after === "LOI" ? "Your letter of interest has been accepted. The LOI-level details and documents are now open." : "Full diligence access is confirmed. The complete data room is now open.";
  await sendEmail({ to: inv.email, toName: inv.name, investorId, subject: `${p.code}: ${STAGE_INFO[after].label}`, text: `Hi ${inv.name},\n\n${what}\n\nOpen ${p.title} in your DEAC Marketplace portal to continue.\n\n— DEAC Team` });
  return after;
}

/**
 * Sets an investor's access on a listing to exactly `target` (e.g. an NDA signed offline). Raising it approves the
 * steps up to the target; lowering it declines the approved steps above it. Pending steps are left for review.
 * Does not touch the Investor CRM tile: callers decide that.
 */
export async function setListingAccess(investorId: string, projectId: string, target: Stage, by: string) {
  const now = new Date();
  const want = (step: Stage) => stageRank(step) <= stageRank(target);
  await db.$transaction(async (tx) => {
    for (const step of ["NDA", "DILIGENCE"] as const) {
      if (want(step)) await tx.dealStep.upsert({ where: { projectId_investorId_step: { projectId, investorId, step } }, create: { projectId, investorId, step, status: "APPROVED", reviewedAt: now, signerName: `Confirmed by ${by}` }, update: { status: "APPROVED", reviewedAt: now } });
      else await tx.dealStep.updateMany({ where: { projectId, investorId, step, status: "APPROVED" }, data: { status: "DECLINED", reviewedAt: now } });
    }
    if (want("LOI")) await tx.loi.upsert({ where: { projectId_investorId: { projectId, investorId } }, create: { projectId, investorId, status: "APPROVED", reviewedAt: now }, update: { status: "APPROVED", reviewedAt: now } });
    else await tx.loi.updateMany({ where: { projectId, investorId, status: "APPROVED" }, data: { status: "DECLINED", reviewedAt: now } });
  });
  const p = await db.project.findUnique({ where: { id: projectId }, select: { code: true } });
  await db.activity.create({ data: { investorId, projectId, kind: "SYSTEM", by, body: `Access to ${p?.code} set to ${STAGE_INFO[target].label}.` } });
}

/**
 * Takes an investor off a listing: declines every pending or approved NDA / LOI / diligence step (so the listing is
 * back to the teaser for them) and deletes their Investor CRM tile, in one transaction. The rows stay as DECLINED
 * history. Used by "Remove from listing" on the investor's CRM record and on the listing's Investor Access table.
 * A master NDA on the investor record still counts as the NDA for every listing; the result says when that applies.
 * The tile only comes back if the investor or the team takes a new step on the listing (touchInterest).
 */
export async function removeFromListing(investorId: string, projectId: string, by: string) {
  const now = new Date();
  const declined = { status: "DECLINED", reviewedAt: now };
  const [, , tiles] = await db.$transaction([
    db.dealStep.updateMany({ where: { projectId, investorId, status: OPEN }, data: declined }),
    db.loi.updateMany({ where: { projectId, investorId, status: OPEN }, data: declined }),
    db.investorInterest.deleteMany({ where: { projectId, investorId } }),
  ]);
  const [inv, p] = await Promise.all([
    db.investor.findUnique({ where: { id: investorId }, select: { ndaSignedAt: true } }),
    db.project.findUnique({ where: { id: projectId }, select: { code: true } }),
  ]);
  const masterNda = !!inv?.ndaSignedAt;
  await db.activity.create({ data: { investorId, projectId, kind: "SYSTEM", by, body: `Removed from ${p?.code}: listing access back to the teaser${masterNda ? " (master NDA on file still opens NDA-level details)" : ""}${tiles.count ? ", Investor CRM tile removed" : ""}.` } });
  return { masterNda };
}
