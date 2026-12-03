"use server";
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { importerEnabled } from "@/lib/extract";
import { isAgentKind } from "@/lib/sales-agents";
import { executeAction, rejectAction, runInProgress, saveAgentSettings } from "@/lib/sales-agents-db";
import { launchAgent } from "@/lib/sales-agents-run";

type Result = { error?: string; ok?: string } | undefined;
const s = (f: FormData, k: string) => (f.get(k) as string | null)?.trim() || null;

function refresh(investorId?: string | null, projectId?: string | null) {
  revalidatePath("/admin/sales-team", "layout");
  revalidatePath("/admin", "layout");
  if (investorId) revalidatePath(`/admin/investors/${investorId}`);
  if (projectId) revalidatePath(`/admin/projects/${projectId}`);
}

/** "Run now" buttons: starts one agent for the signed-in team member. The work runs after the page responds. */
export async function runAgentNow(_: Result, f: FormData): Promise<Result> {
  const me = await requireAdmin();
  const agent = s(f, "agent");
  if (!isAgentKind(agent)) return { error: "Unknown agent." };
  if (!importerEnabled()) return { error: "The AI Sales Team needs an Anthropic API key: add ANTHROPIC_API_KEY in Vercel → Settings → Environment Variables, then redeploy." };
  const investorId = s(f, "investorId"), projectId = s(f, "projectId");
  if (await runInProgress(agent, { ...(investorId ? { investorId } : {}), ...(projectId ? { projectId } : {}) })) return { error: "This agent is already working on it. Give it a minute." };
  try {
    const { work } = await launchAgent({ agent, trigger: "MANUAL", investorId, projectId, goal: s(f, "goal") ?? "", actorId: me.id, requestedBy: me.name });
    after(work);
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  refresh(investorId, projectId);
  return { ok: "Started. This page updates when it's done (usually under a minute or two)." };
}

/** Approve (or Retry) a suggestion. Drafts can be edited first. */
export async function approveAgentAction(_: Result, f: FormData): Promise<Result> {
  const me = await requireAdmin();
  const r = await executeAction(String(f.get("id")), { id: me.id, name: me.name }, f.has("body") ? { subject: s(f, "subject") ?? undefined, body: s(f, "body") ?? undefined } : undefined);
  refresh(s(f, "investorId"), s(f, "projectId"));
  return r.ok ? { ok: "Done." } : { error: r.error };
}

export async function rejectAgentAction(f: FormData) {
  const me = await requireAdmin();
  await rejectAction(String(f.get("id")), me.name);
  refresh(s(f, "investorId"), s(f, "projectId"));
}

export async function saveSalesTeamSettings(_: { error?: string; ok?: boolean } | undefined, f: FormData): Promise<{ error?: string; ok?: boolean }> {
  const me = await requireAdmin();
  const on = (k: string) => f.get(k) === "on";
  await saveAgentSettings({
    ownerId: s(f, "ownerId"),
    nightly: on("nightly"), autoDrafts: on("autoDrafts"), autoTasks: on("autoTasks"), webResearch: on("webResearch"),
    staleDays: f.get("staleDays"), maxInvestors: f.get("maxInvestors"), briefDays: f.get("briefDays"), cooldownDays: f.get("cooldownDays"),
  }, me.name);
  refresh();
  return { ok: true };
}
