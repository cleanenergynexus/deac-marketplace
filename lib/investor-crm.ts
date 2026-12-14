// Investor CRM helpers shared by the board, contact record and lists. No database access here.
import type { PipelineStage } from "./pipeline";
import { csv } from "./format";
import { marketMatches } from "./regions";

/**
 * Marketplace steps that move an investor's tile forward on its own, and the Investor CRM column each one targets.
 * A step only moves a tile when the listing's funnel still has that column and the tile is in an earlier column.
 */
export const STEP_STAGE = {
  ADDED: "INTERESTED",
  FAVORITE: "INTERESTED",
  INTAKE: "INTERESTED",
  NDA: "NDA_SIGNED",
  LOI: "LOI_SUBMITTED",
  LOI_APPROVED: "LOI_ACCEPTED",
  DILIGENCE: "IN_DILIGENCE",
} as const;
export type InterestStep = keyof typeof STEP_STAGE;

/** Labels for InvestorInterest.source, saying how the investor came to the listing. */
export const STEP_SOURCE: Record<InterestStep, string> = {
  ADDED: "Added by team",
  FAVORITE: "Starred on marketplace",
  INTAKE: "Intake request",
  NDA: "NDA",
  LOI: "Letter of interest",
  LOI_APPROVED: "Letter of interest",
  DILIGENCE: "Diligence",
};

/**
 * Where a tile should sit after a marketplace step. Moves forward only: a tile already further along
 * (or moved by hand into a later column, including Closed / Passed) stays put.
 */
export function advanceStage(stages: readonly PipelineStage[], current: string | null | undefined, target: string): string {
  const at = (v?: string | null) => (v ? stages.findIndex((s) => s.value === v) : -1);
  const cur = at(current);
  const next = at(target);
  if (cur < 0) return next >= 0 ? target : stages[0].value; // new tile, or its column was removed
  return next > cur ? target : current!;
}

type Mandate = { preferredStates: string; preferredRegions: string; dealTypes: string; facilityTypes: string; mwMin: number | null; mwMax: number | null };
type Listing = { state: string; country: string; dealType: string; facilityType: string; mw: number };

/** Does a listing fit an investor's stated mandate (markets, deal types, facility types, size)? Empty preferences match anything. */
export function fitsMandate(inv: Mandate, p: Listing): boolean {
  const deals = csv(inv.dealTypes), types = csv(inv.facilityTypes);
  return marketMatches(csv(inv.preferredStates), csv(inv.preferredRegions), p.state, p.country)
    && (!deals.length || deals.includes(p.dealType))
    && (!types.length || types.includes(p.facilityType))
    && (inv.mwMin == null || p.mw >= inv.mwMin)
    && (inv.mwMax == null || p.mw <= inv.mwMax);
}

/** Company names compare without case or extra spaces, so "Meridian  Partners" and "meridian partners" are one firm. */
export const firmKey = (name: string) => name.replace(/\s+/g, " ").trim().toLowerCase();

/** Badge color for an investor's membership stage (Applied, Approved Member...). */
export const memberTone = (stage: string) => (stage === "APPLIED" ? "amber" : ["APPROVED", "ACTIVE"].includes(stage) ? "green" : stage === "DECLINED" ? "red" : "slate") as "amber" | "green" | "red" | "slate";

/**
 * Listing access a board column stands for: moving a tile to "NDA Signed" (or later) means the NDA is confirmed,
 * "LOI Accepted" the LOI, "In Diligence" the full data room. Columns before those, or funnels without them, mean nothing.
 */
export function accessForColumn(stages: readonly PipelineStage[], stage: string): "NDA" | "LOI" | "DILIGENCE" | null {
  const at = stages.findIndex((s) => s.value === stage);
  if (at < 0 || stage === "PASSED") return null; // "Passed" sits at the end but opens nothing
  const reached = (v: string) => { const i = stages.findIndex((s) => s.value === v); return i >= 0 && at >= i; };
  if (reached(STEP_STAGE.DILIGENCE)) return "DILIGENCE";
  if (reached(STEP_STAGE.LOI_APPROVED)) return "LOI";
  if (reached(STEP_STAGE.NDA)) return "NDA";
  return null;
}

/** The "Are you sure?" text for Remove from listing (CRM record and the listing's Investor Access table). */
export function removeMessage(inv: { name: string; ndaSignedAt: Date | null }, code: string) {
  return `Remove ${inv.name} from ${code}? Their access goes back to the teaser, any pending or approved NDA, LOI and diligence steps are declined, and the Investor CRM tile is removed. Their history stays.${inv.ndaSignedAt ? ` ${inv.name} has a master NDA on file, which still opens NDA-level details on every listing; clear its date on their record to close those too.` : ""}`;
}
