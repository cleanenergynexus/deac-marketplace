import "server-only";
// Moving an investor's tile on the Investor CRM board. The one writer for a hand-made move: the board's stage picker
// (app/actions/investors.ts setInterestStage) and an approved AI Sales Team suggestion (lib/sales-agents-db.ts).
import { db } from "@/lib/db";
import { confirmListingAccess } from "@/lib/access-db";
import { accessForColumn } from "@/lib/investor-crm";
import { funnelStages, pipelineLabel } from "@/lib/pipeline";
import { getInvestorPipeline } from "@/lib/pipeline-db";

export type MoveResult = { ok: true; moved: boolean; accessChanged: boolean; investorId: string; projectId: string } | { ok: false; error: string };

/**
 * Moves one tile to `stage` and logs it. The column stands for listing access too ("NDA Signed" confirms the NDA on
 * the listing, and so on; never lowers it). With `expectFrom`, the move only happens while the tile is still in that
 * column (compare-and-set), so a suggestion made before someone moved the tile by hand can't drag it around.
 */
export async function moveInterestStage(id: string, stage: string, by: string, expectFrom?: string): Promise<MoveResult> {
  const row = await db.investorInterest.findUnique({ where: { id }, include: { project: { select: { dealType: true, code: true, title: true } } } });
  if (!row) return { ok: false, error: "That investor is no longer on this listing." };
  const stages = funnelStages(await getInvestorPipeline(), row.project.dealType);
  if (!stages.some((x) => x.value === stage)) return { ok: false, error: "That stage isn't in this deal type's funnel." };
  if (row.stage === stage) return { ok: true, moved: false, accessChanged: false, investorId: row.investorId, projectId: row.projectId };
  const { count } = await db.investorInterest.updateMany({ where: { id, stage: expectFrom ?? row.stage }, data: { stage } });
  if (!count) return { ok: false, error: `The tile was moved to ${pipelineLabel(stages, (await db.investorInterest.findUnique({ where: { id }, select: { stage: true } }))?.stage ?? "")} since this was suggested.` };
  await db.activity.create({ data: { investorId: row.investorId, projectId: row.projectId, kind: "STAGE", body: `${row.project.code} (${row.project.title}) stage → ${pipelineLabel(stages, stage)}`, by } });
  const access = accessForColumn(stages, stage);
  const accessChanged = !!access && !!(await confirmListingAccess(row.investorId, row.projectId, access, by));
  return { ok: true, moved: true, accessChanged, investorId: row.investorId, projectId: row.projectId };
}
