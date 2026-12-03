import "server-only";
// AI Sales Team: the only writers of AgentRun / AgentAction rows (state machines in lib/sales-agents.ts), the settings
// row, and the facts the agents read.
import { db } from "@/lib/db";
import { createDraft } from "@/lib/gmail-db";
import { draftUrl } from "@/lib/gmail";
import { applySignature } from "@/lib/signature";
import { notifyTaskAssignee } from "@/lib/task-mail";
import { moveInterestStage } from "@/lib/investor-board-db";
import { getInvestorPipeline } from "@/lib/pipeline-db";
import { funnelStages, pipelineLabel } from "@/lib/pipeline";
import { nextStage } from "@/lib/sprints";
import { assertNever } from "@/lib/tasks";
import {
  DEFAULT_SETTINGS, effectiveActionStatus, isDecidable, normalizeSettings, parsePayload, parseSettings, proposalBlocked, runsWithoutApproval,
  type ActionPayload, type AgentKind, type AgentSettings, type PipelineRow, type RunTrigger,
} from "@/lib/sales-agents";

const SETTINGS_ID = "default";

// ---------- Settings ----------

export async function getAgentSettings(): Promise<AgentSettings> {
  const row = await db.agentSettingsRow.findUnique({ where: { id: SETTINGS_ID } });
  return row ? parseSettings(row.config) : DEFAULT_SETTINGS;
}

export async function saveAgentSettings(raw: unknown, by: string) {
  const s = normalizeSettings(raw);
  if (s.ownerId && !(await db.user.count({ where: { id: s.ownerId, role: "ADMIN" } }))) s.ownerId = null;
  const config = JSON.stringify(s);
  await db.agentSettingsRow.upsert({ where: { id: SETTINGS_ID }, create: { id: SETTINGS_ID, config, updatedBy: by }, update: { config, updatedBy: by } });
  return s;
}

/** Team member the agents work for: drafts go to their Gmail, tasks to them. Manual runs work for whoever ran them. */
export async function resolveActor(actorId: string | null, s: AgentSettings) {
  const id = actorId ?? s.ownerId;
  const u = id ? await db.user.findFirst({ where: { id, role: "ADMIN" }, select: { id: true, name: true, email: true, bookingUrl: true, emailSignature: true } }) : null;
  if (u) return u;
  // Nightly with no owner set: the first Admin with Gmail linked.
  return db.user.findFirst({ where: { role: "ADMIN", staffLevel: "ADMIN", gmail: { isNot: null } }, orderBy: { createdAt: "asc" }, select: { id: true, name: true, email: true, bookingUrl: true, emailSignature: true } });
}
export type Actor = NonNullable<Awaited<ReturnType<typeof resolveActor>>>;

// ---------- Runs ----------

export async function startRun(o: { agent: AgentKind; trigger: RunTrigger; parentId?: string | null; investorId?: string | null; projectId?: string | null; actorId?: string | null; requestedBy?: string | null }) {
  return db.agentRun.create({ data: { agent: o.agent, trigger: o.trigger, status: "RUNNING", parentId: o.parentId ?? null, investorId: o.investorId ?? null, projectId: o.projectId ?? null, actorId: o.actorId ?? null, requestedBy: o.requestedBy ?? null } });
}

/** RUNNING → DONE. The where clause keeps a late finish from rewriting a run that already failed. */
export const finishRun = (id: string, summary: string, output: unknown) =>
  db.agentRun.updateMany({ where: { id, status: "RUNNING" }, data: { status: "DONE", summary: summary.slice(0, 4000), output: JSON.stringify(output), error: null, finishedAt: new Date() } });

export const failRun = (id: string, error: string) =>
  db.agentRun.updateMany({ where: { id, status: "RUNNING" }, data: { status: "FAILED", error: error.slice(0, 1000), finishedAt: new Date() } });

/** Is this agent already working on this investor / listing? (a second click must not start a twin) */
export async function runInProgress(agent: AgentKind, where: { investorId?: string; projectId?: string }) {
  const since = new Date(Date.now() - 15 * 60 * 1000);
  return !!(await db.agentRun.findFirst({ where: { agent, status: "RUNNING", startedAt: { gt: since }, ...where }, select: { id: true } }));
}

// ---------- Actions ----------

type Proposal = { runId: string; agent: AgentKind; dedupeKey: string; investorId: string | null; projectId: string | null; title: string; reason: string; payload: ActionPayload };

/**
 * Records what an agent wants done, unless the same suggestion is already open or was decided recently.
 * Drafts (and tasks, if allowed) run straight away under the settings; board moves always wait for Approve.
 */
export async function proposeAction(p: Proposal, s: AgentSettings): Promise<string | null> {
  const twins = await db.agentAction.findMany({ where: { dedupeKey: p.dedupeKey }, select: { status: true, updatedAt: true }, orderBy: { createdAt: "desc" }, take: 5 });
  if (proposalBlocked(twins, s.cooldownDays)) return null;
  const a = await db.agentAction.create({
    data: { runId: p.runId, agent: p.agent, kind: p.payload.kind, status: "PROPOSED", dedupeKey: p.dedupeKey, investorId: p.investorId, projectId: p.projectId, title: p.title.slice(0, 300), reason: p.reason.slice(0, 2000), payload: JSON.stringify(p.payload) },
  });
  if (runsWithoutApproval(p.payload.kind, s)) await executeAction(a.id, { id: null, name: "Automatic" });
  return a.id;
}

type Decider = { id: string | null; name: string };

/**
 * Approve (or Retry): PROPOSED/FAILED → EXECUTING → DONE | FAILED. The compare-and-set means a double click, two tabs
 * or the auto path racing a person run it once.
 */
export async function executeAction(id: string, by: Decider, edits?: { subject?: string; body?: string }): Promise<{ ok: true } | { ok: false; error: string }> {
  const a = await db.agentAction.findUnique({ where: { id } });
  if (!a) return { ok: false, error: "That suggestion no longer exists." };
  const status = effectiveActionStatus(a.status, a.updatedAt);
  if (!isDecidable(status)) return { ok: false, error: status === "EXECUTING" ? "It's already being done." : `It was already ${status.toLowerCase()}.` };
  let payload = parsePayload(a.payload);
  if (!payload) return { ok: false, error: "This suggestion can't be read. Reject it." };
  if (payload.kind === "DRAFT_EMAIL" && edits) {
    payload = { ...payload, subject: edits.subject?.trim() || payload.subject, body: edits.body?.trim() || payload.body };
  }
  // a.status, not the effective one: a stale EXECUTING row is retried by matching what is stored.
  const { count } = await db.agentAction.updateMany({ where: { id, status: a.status, updatedAt: a.updatedAt }, data: { status: "EXECUTING", payload: JSON.stringify(payload), error: null, decidedBy: by.name, decidedAt: new Date() } });
  if (!count) return { ok: false, error: "Someone else just decided on this. Reload the page." };
  try {
    const result = await perform(payload, a, by);
    await db.agentAction.update({ where: { id }, data: { status: "DONE", result: JSON.stringify(result) } });
    return { ok: true };
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    await db.agentAction.update({ where: { id }, data: { status: "FAILED", error } });
    return { ok: false, error };
  }
}

/** Reject: PROPOSED/FAILED → REJECTED. */
export async function rejectAction(id: string, by: string) {
  const a = await db.agentAction.findUnique({ where: { id }, select: { status: true, updatedAt: true } });
  if (!a || !isDecidable(effectiveActionStatus(a.status, a.updatedAt))) return false;
  const { count } = await db.agentAction.updateMany({ where: { id, status: a.status, updatedAt: a.updatedAt }, data: { status: "REJECTED", decidedBy: by, decidedAt: new Date() } });
  return count > 0;
}

async function perform(p: ActionPayload, a: { investorId: string | null; projectId: string | null; agent: string }, by: Decider): Promise<Record<string, unknown>> {
  switch (p.kind) {
    case "DRAFT_EMAIL": {
      const sender = await db.user.findUnique({ where: { id: p.senderId }, select: { emailSignature: true, name: true } });
      const text = sender?.emailSignature ? applySignature(p.body, sender.emailSignature) : `${p.body.trimEnd()}\n\n${sender?.name ?? ""}`.trimEnd();
      const d = await createDraft(p.senderId, { to: p.to, toName: p.toName, cc: p.cc, subject: p.subject, text, threadId: p.threadId, inReplyTo: p.inReplyTo });
      const note = { kind: "SYSTEM", subject: p.subject, body: `AI Sales Team saved a draft in ${d.mailbox}'s Gmail: "${p.subject}". Not sent: review and send it from Gmail.`, by: "AI Sales Team", projectId: a.projectId };
      if (p.recipient.kind === "INVESTOR") await db.activity.create({ data: { ...note, investorId: p.recipient.id } });
      else {
        const c = await db.contact.findUnique({ where: { id: p.recipient.id }, select: { developerId: true } });
        if (c) await db.activity.create({ data: { ...note, contactId: p.recipient.id, developerId: c.developerId } });
      }
      return { mailbox: d.mailbox, draftId: d.draftId, messageId: d.messageId, threadId: d.threadId, url: draftUrl(d.mailbox, d.messageId) };
    }
    case "CREATE_TASK": {
      const task = await db.activity.create({
        data: {
          kind: "TASK", subject: p.subject, body: p.body, by: `AI Sales Team${by.id ? ` · approved by ${by.name}` : ""}`,
          dueAt: p.dueInDays != null ? new Date(Date.now() + p.dueInDays * 86_400_000) : null,
          assigneeId: p.assigneeId, investorId: p.investorId, contactId: p.contactId, developerId: p.developerId, projectId: p.projectId,
        },
      });
      // The assignee hears about it like any other task (skipped when they approved it themselves).
      if (p.assigneeId) await notifyTaskAssignee(task, { id: by.id ?? "", name: by.id ? by.name : "AI Sales Team" });
      return { taskId: task.id };
    }
    case "MOVE_STAGE": {
      const r = await moveInterestStage(p.interestId, p.toStage, by.id ? by.name : "AI Sales Team", p.fromStage);
      if (!r.ok) throw new Error(r.error);
      return { moved: r.moved, accessChanged: r.accessChanged };
    }
    default:
      return assertNever(p);
  }
}

// ---------- What the agents read ----------

const OPEN_COLUMNS_EXCLUDED = ["CLOSED", "PASSED"];
const TOUCH_KINDS = ["NOTE", "CALL", "EMAIL", "MEETING", "TASK"];

/** Every open investor-listing tile with the facts the Sales Manager triages on. */
export async function loadPipeline(now = new Date()): Promise<PipelineRow[]> {
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const [pipeline, interests] = await Promise.all([
    getInvestorPipeline(),
    db.investorInterest.findMany({
      where: { stage: { notIn: OPEN_COLUMNS_EXCLUDED }, project: { dealStage: { not: "CLOSED" } } },
      include: {
        investor: { select: { id: true, name: true, firm: true, investorType: true, user: { select: { id: true } } } },
        project: { select: { id: true, code: true, title: true, dealType: true } },
      },
    }),
  ]);
  if (!interests.length) return [];
  const investorIds = [...new Set(interests.map((i) => i.investorId))];
  const userIds = interests.flatMap((i) => (i.investor.user ? [i.investor.user.id] : []));
  const [touches, tasks, steps, lois, views, favs] = await Promise.all([
    db.activity.groupBy({ by: ["investorId"], where: { investorId: { in: investorIds }, kind: { in: TOUCH_KINDS }, OR: [{ kind: { not: "TASK" } }, { doneAt: { not: null } }] }, _max: { createdAt: true } }),
    db.activity.findMany({ where: { investorId: { in: investorIds }, kind: "TASK", doneAt: null }, select: { investorId: true, projectId: true, dueAt: true } }),
    db.dealStep.findMany({ where: { investorId: { in: investorIds }, status: "PENDING" }, select: { investorId: true, projectId: true, step: true } }),
    db.loi.findMany({ where: { investorId: { in: investorIds }, status: "PENDING" }, select: { investorId: true, projectId: true } }),
    db.trackEvent.groupBy({ by: ["userId", "projectId", "kind"], where: { userId: { in: userIds }, projectId: { not: null }, createdAt: { gt: weekAgo }, kind: { in: ["VIEW", "DOWNLOAD", "OPEN"] } }, _count: true }),
    db.favorite.findMany({ where: { investorId: { in: investorIds } }, select: { investorId: true, projectId: true } }),
  ]);
  const lastTouch = new Map(touches.map((t) => [t.investorId!, t._max.createdAt]));
  return interests.map((it) => {
    const stages = funnelStages(pipeline, it.project.dealType);
    const next = nextStage(stages, it.stage);
    const mine = tasks.filter((t) => t.investorId === it.investorId && (!t.projectId || t.projectId === it.projectId));
    const uid = it.investor.user?.id;
    const ev = (kinds: string[]) => views.filter((v) => v.userId === uid && v.projectId === it.projectId && kinds.includes(v.kind)).reduce((s, v) => s + v._count, 0);
    return {
      interestId: it.id,
      investorId: it.investorId,
      investorName: it.investor.name,
      firm: it.investor.firm,
      investorType: it.investor.investorType,
      projectId: it.projectId,
      projectCode: it.project.code,
      projectTitle: it.project.title,
      dealType: it.project.dealType,
      stage: it.stage,
      stageLabel: pipelineLabel(stages, it.stage),
      nextStage: next && !OPEN_COLUMNS_EXCLUDED.includes(next.value) ? { value: next.value, label: next.label } : null,
      stageSince: it.updatedAt,
      lastTouch: lastTouch.get(it.investorId) ?? null,
      openTasks: mine.length,
      overdueTasks: mine.filter((t) => t.dueAt && t.dueAt < now).length,
      pendingReview: [
        ...steps.filter((s) => s.investorId === it.investorId && s.projectId === it.projectId).map((s) => (s.step === "NDA" ? "NDA" : "Diligence request")),
        ...(lois.some((l) => l.investorId === it.investorId && l.projectId === it.projectId) ? ["LOI"] : []),
      ],
      views7d: uid ? ev(["VIEW", "OPEN"]) : 0,
      downloads7d: uid ? ev(["DOWNLOAD"]) : 0,
      favorite: favs.some((f) => f.investorId === it.investorId && f.projectId === it.projectId),
    };
  });
}

/** The latest finished run of an agent about one investor or listing. */
export const latestRun = (agent: AgentKind, where: { investorId?: string; projectId?: string }) =>
  db.agentRun.findFirst({ where: { agent, ...where }, orderBy: { startedAt: "desc" } });
