import "server-only";
import { fundingLabel, fundingStated } from "./funding";
// AI Sales Team: what each agent does when it runs. Code decides the order of work (gather facts → one structured
// Claude answer → actions); Claude decides what to say and suggest. Every run records its own result or error.
import Anthropic from "@anthropic-ai/sdk";
import { db } from "@/lib/db";
import { projectFactsText } from "@/lib/wizard";
import { valuationFacts, webSourcesOf } from "@/lib/wizard-run";
import { getScreeningTemplate } from "@/lib/screening-db";
import { parseAnswers, progress as screeningProgress, questionsFor } from "@/lib/screening";
import { getInvestorPipeline } from "@/lib/pipeline-db";
import { funnelStages, pipelineLabel } from "@/lib/pipeline";
import { csv } from "@/lib/format";
import { INVESTOR_STAGES, stageLabel } from "@/lib/constants";
import { progress as sprintProgress } from "@/lib/sprints";
import { assertNever } from "@/lib/tasks";
import {
  INTEL_SCHEMA, INTEL_SYSTEM, MANAGER_SCHEMA, MANAGER_SYSTEM, READINESS_SCHEMA, READINESS_SYSTEM, SCHEDULER_SCHEMA, SCHEDULER_SYSTEM,
  dedupeKey, gateScore, pipelineDigest, readinessChecklist, triage,
  type AgentKind, type AgentSettings, type IntelOutput, type ManagerOutput, type ReadinessFacts, type ReadinessOutput, type RunTrigger, type SchedulerOutput,
} from "@/lib/sales-agents";
import { failRun, finishRun, getAgentSettings, latestRun, loadPipeline, proposeAction, resolveActor, startRun, type Actor } from "@/lib/sales-agents-db";

const MODEL = "claude-opus-5-5";
type Effort = "low" | "medium" | "high";

const trimTo = (s: string | null | undefined, n: number) => { const t = (s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const day = (d: Date) => d.toISOString().slice(0, 10);

/** One structured answer from Claude (JSON matching `schema`). */
async function ask<T>(system: string, text: string, schema: object, effort: Effort): Promise<T> {
  const client = new Anthropic(); // reads ANTHROPIC_API_KEY
  const final = await client.beta.messages.stream({
    model: MODEL,
    max_tokens: 32000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system,
    output_config: { effort, format: { type: "json_schema", schema: schema as Record<string, unknown> } },
    messages: [{ role: "user", content: text }],
  }).finalMessage();
  if (final.stop_reason === "refusal") throw new Error("Claude declined this request.");
  if (final.stop_reason === "max_tokens") throw new Error("Claude's answer got too long.");
  return JSON.parse(final.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("")) as T;
}

/** Web research notes with sources (structured outputs can't carry web citations, hence a separate call). */
async function research(system: string, text: string) {
  const client = new Anthropic();
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: text }];
  const all: Anthropic.Beta.BetaContentBlock[] = [];
  let final: Anthropic.Beta.BetaMessage | null = null;
  for (let round = 0; round < 4; round++) {
    final = await client.beta.messages.stream({
      model: MODEL, max_tokens: 16000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", system,
      output_config: { effort: "medium" },
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 6 }, { type: "web_fetch_20260209", name: "web_fetch", max_uses: 3 }],
      messages,
    }).finalMessage();
    all.push(...final.content);
    if (final.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: final.content });
  }
  const notes = all.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
  return { notes: final?.stop_reason === "refusal" ? "" : notes, sources: webSourcesOf(all) };
}

function friendly(e: unknown) {
  return e instanceof Anthropic.AuthenticationError ? "The Anthropic API key was rejected. Check ANTHROPIC_API_KEY in Vercel."
    : e instanceof Anthropic.RateLimitError ? "Claude is busy right now (rate limit). Try again in a minute."
    : e instanceof Anthropic.BadRequestError ? `Claude couldn't process this: ${e.message}`
    : e instanceof Anthropic.APIError ? `Claude API error (${e.status}). Try again.`
    : e instanceof SyntaxError ? "Claude's answer couldn't be read. Try again."
    : e instanceof Error ? e.message : "Something went wrong.";
}

/** Runs one agent body and records DONE / FAILED. Never throws (it runs after the page responded). */
async function guarded(runId: string, body: () => Promise<{ summary: string; output: unknown }>) {
  try {
    const r = await body();
    await finishRun(runId, r.summary, r.output);
  } catch (e) {
    console.error("[sales-agents] run failed", runId, e);
    await failRun(runId, friendly(e)).catch(() => {});
  }
}

/** Runs async work a few at a time. */
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// ---------- Investor Intelligence ----------

async function investorContext(investorId: string) {
  const inv = await db.investor.findUniqueOrThrow({
    where: { id: investorId },
    include: {
      company: true,
      user: { select: { id: true, status: true, createdAt: true } },
      interests: { include: { project: { select: { id: true, code: true, title: true, mw: true, dealType: true, facilityType: true, state: true, country: true, fundingNeeded: true } } } },
      lois: { select: { projectId: true, status: true, amount: true, structure: true, message: true } },
      dealSteps: { select: { projectId: true, step: true, status: true } },
      analysisRequests: { select: { projectId: true, focusAreas: true, questions: true, status: true } },
      favorites: { select: { project: { select: { code: true } } } },
    },
  });
  const [pipeline, acts, events] = await Promise.all([
    getInvestorPipeline(),
    db.activity.findMany({ where: { investorId, kind: { in: ["NOTE", "CALL", "EMAIL", "MEETING", "TASK"] } }, orderBy: { createdAt: "desc" }, take: 30 }),
    inv.user ? db.trackEvent.findMany({ where: { userId: inv.user.id, createdAt: { gt: new Date(Date.now() - 60 * 86_400_000) } }, select: { kind: true, label: true, projectId: true, durationMs: true }, take: 2000 }) : [],
  ]);
  const codes = new Map(inv.interests.map((i) => [i.projectId, i.project.code]));
  const byListing = new Map<string, { views: number; minutes: number; downloads: number }>();
  for (const e of events) {
    if (!e.projectId) continue;
    const k = codes.get(e.projectId) ?? e.projectId;
    const r = byListing.get(k) ?? { views: 0, minutes: 0, downloads: 0 };
    if (e.kind === "VIEW") { r.views++; r.minutes += (e.durationMs ?? 0) / 60000; }
    if (e.kind === "DOWNLOAD" || e.kind === "OPEN") r.downloads++;
    byListing.set(k, r);
  }
  const lines = [
    `INVESTOR: ${inv.name}${inv.title ? `, ${inv.title}` : ""}${inv.firm ? ` at ${inv.firm}` : ""}. Email domain: ${inv.email.split("@")[1] ?? ""}.`,
    `Type: ${inv.investorType ?? "unknown"}. Membership: ${stageLabel(INVESTOR_STAGES, inv.stage)}. Source: ${inv.source ?? "unknown"}. Relationship owner: ${inv.owner ?? "none"}.`,
    `Stated mandate: deal types ${csv(inv.dealTypes).join(", ") || "any"}; facility types ${csv(inv.facilityTypes).join(", ") || "any"}; markets ${[...csv(inv.preferredStates), ...csv(inv.preferredRegions)].join(", ") || "any"}; size ${inv.mwMin ?? "?"}–${inv.mwMax ?? "?"} MW; check $${inv.checkMin ?? "?"}–$${inv.checkMax ?? "?"}. Accredited: ${inv.accredited ? "yes" : "no"}.`,
    inv.company && `COMPANY: ${inv.company.name}${inv.company.website ? ` (${inv.company.website})` : ""}${inv.company.aum ? `, AUM $${inv.company.aum}` : ""}. ${trimTo(inv.company.notes, 1500)}`,
    inv.notes && `TEAM NOTES ON THE INVESTOR: ${trimTo(inv.notes, 3000)}`,
    `LISTINGS THEY ARE ON:\n${inv.interests.map((i) => {
      const st = funnelStages(pipeline, i.project.dealType);
      const steps = [...inv.dealSteps.filter((d) => d.projectId === i.projectId).map((d) => `${d.step} ${d.status.toLowerCase()}`), ...inv.lois.filter((l) => l.projectId === i.projectId).map((l) => `LOI ${l.status.toLowerCase()}${l.amount ? ` $${l.amount}` : ""}${l.structure ? ` (${l.structure})` : ""}`)];
      return `- ${i.project.code} ${i.project.title}: ${i.project.mw} MW ${i.project.facilityType} ${i.project.dealType.toLowerCase()} in ${i.project.state || i.project.country}, funding ${fundingLabel(i.project.fundingNeeded, { compact: false, empty: "not stated" })}. Board: ${pipelineLabel(st, i.stage)}. ${steps.join(", ")}`;
    }).join("\n") || "none"}`,
    inv.favorites.length ? `STARRED: ${inv.favorites.map((f) => f.project.code).join(", ")}` : "",
    inv.analysisRequests.length ? `INTAKE REQUESTS: ${inv.analysisRequests.map((r) => `${codes.get(r.projectId) ?? ""} focus ${r.focusAreas}; ${trimTo(r.questions, 400)}`).join(" | ")}` : "",
    byListing.size ? `PLATFORM ACTIVITY (last 60 days): ${[...byListing].map(([k, r]) => `${k}: ${r.views} page views, ${Math.round(r.minutes)} min, ${r.downloads} files opened`).join("; ")}` : "PLATFORM ACTIVITY: none recorded in the last 60 days.",
    `CRM TIMELINE (newest first; emails are synced from Gmail):\n${acts.map((a) => `- ${day(a.createdAt)} ${a.kind.toLowerCase()}${a.outcome ? ` ${a.outcome.toLowerCase()}` : ""}${a.subject ? ` "${a.subject}"` : ""}${a.kind === "TASK" ? (a.doneAt ? " (done)" : " (open)") : ""}: ${trimTo(a.body, 700)}`).join("\n") || "nothing logged"}`,
  ];
  return { inv, text: lines.filter(Boolean).join("\n\n") };
}

async function intelBody(runId: string, investorId: string, s: AgentSettings) {
  const { inv, text } = await investorContext(investorId);
  let web = "", sources: { title: string; url: string }[] = [];
  if (s.webResearch && (inv.firm || inv.company)) {
    const r = await research(INTEL_SYSTEM, `${text}\n\nResearch this investor and their firm on the web: strategy, recent data center or digital infrastructure deals, fund size, people. Write short notes, each with its source URL. Public information only.`);
    web = r.notes; sources = r.sources;
  }
  const out = await ask<IntelOutput>(INTEL_SYSTEM, `${text}${web ? `\n\nWEB RESEARCH NOTES (leads, weaker than the CRM):\n${web}` : ""}\n\nWrite the investor brief.`, INTEL_SCHEMA, "medium");
  return { summary: out.summary, output: { ...out, webSources: sources } };
}

// ---------- Scheduler ----------

async function schedulerBody(runId: string, investorId: string, projectId: string | null, goal: string, actor: Actor, s: AgentSettings) {
  const [{ inv, text }, gmail, brief] = await Promise.all([
    investorContext(investorId),
    db.gmailAccount.findUnique({ where: { userId: actor.id }, select: { email: true } }),
    latestRun("INVESTOR_INTEL", { investorId }),
  ]);
  // The newest email with them in the sender's own mailbox: the draft can answer in that conversation.
  const lastEmail = gmail ? await db.activity.findFirst({ where: { investorId, kind: "EMAIL", mailbox: gmail.email, gmailThreadId: { not: null } }, orderBy: { createdAt: "desc" } }) : null;
  const intel = brief?.status === "DONE" ? (JSON.parse(brief.output) as IntelOutput) : null;
  const project = projectId ? await db.project.findUnique({ where: { id: projectId }, select: { code: true, title: true } }) : null;
  const prompt = [
    text,
    intel && `LATEST INVESTOR BRIEF (${day(brief!.startedAt)}): ${intel.summary} Next best action: ${intel.nextBestAction}`,
    `SENDER: ${actor.name} (${actor.email}) at DEAC. Booking link: ${actor.bookingUrl || "none"}. Today: ${day(new Date())}.`,
    project && `THIS FOLLOW-UP IS ABOUT: ${project.code} ${project.title}.`,
    `GOAL FROM THE SALES MANAGER: ${goal || "Keep the conversation moving toward the next step on the listing."}`,
    lastEmail ? `LAST EMAIL IN THE SENDER'S MAILBOX (${day(lastEmail.createdAt)}, ${lastEmail.outcome === "SENT" ? "sent by DEAC" : "from the investor"}): subject "${lastEmail.subject}". ${trimTo(lastEmail.body, 1500)}\nSet replyInThread true to answer in that conversation (keep the subject), false to start a new one.` : "There is no email conversation with this investor in the sender's mailbox: start a new one.",
    "Write the next email and a follow-up task for the sender.",
  ].filter(Boolean).join("\n\n");
  const out = await ask<SchedulerOutput>(SCHEDULER_SYSTEM, prompt, SCHEDULER_SCHEMA, "low");
  if (out.needsEmail && out.body.trim()) {
    const inThread = out.replyInThread && !!lastEmail;
    const subject = inThread ? (/^re:/i.test(lastEmail!.subject ?? "") ? lastEmail!.subject! : `Re: ${lastEmail!.subject ?? out.subject}`) : out.subject;
    await proposeAction({
      runId, agent: "SCHEDULER", dedupeKey: dedupeKey("SCHEDULER", "DRAFT_EMAIL", investorId, projectId), investorId, projectId,
      title: `Email ${inv.name}: ${subject}`, reason: goal || out.summary,
      payload: { kind: "DRAFT_EMAIL", senderId: actor.id, to: inv.email, toName: inv.name, cc: [], subject, body: out.body.trim(), recipient: { kind: "INVESTOR", id: investorId }, threadId: inThread ? lastEmail!.gmailThreadId : null, inReplyTo: inThread ? lastEmail!.emailMessageId : null },
    }, s);
  }
  if (out.needsTask && out.taskTitle.trim()) {
    await proposeAction({
      runId, agent: "SCHEDULER", dedupeKey: dedupeKey("SCHEDULER", "CREATE_TASK", investorId, projectId), investorId, projectId,
      title: out.taskTitle.trim(), reason: out.summary,
      payload: { kind: "CREATE_TASK", subject: out.taskTitle.trim(), body: [out.taskDetails.trim(), out.meeting.propose ? `Meeting: ${out.meeting.purpose} (${out.meeting.minutes} min)` : ""].filter(Boolean).join("\n\n"), dueInDays: Math.min(60, Math.max(0, out.taskDueInDays)), assigneeId: actor.id, investorId, contactId: null, developerId: null, projectId },
    }, s);
  }
  return { summary: out.summary, output: { ...out, inThread: !!(out.replyInThread && lastEmail) } };
}

// ---------- Project Readiness ----------

async function readinessFacts(projectId: string) {
  const p = await db.project.findUniqueOrThrow({
    where: { id: projectId },
    include: { developer: { select: { id: true, company: true, website: true } }, screening: true, contact: true, sprints: { orderBy: { startedAt: "desc" }, take: 1, include: { tasks: { select: { doneAt: true } } } } },
  });
  const roomId = p.linkedToId ?? p.id; // linked listings share their original's data room
  const [folders, files, teaser, template] = await Promise.all([
    db.dataRoomFolder.findMany({ where: { projectId: roomId }, select: { id: true, parentId: true, name: true } }),
    db.dataRoomFile.findMany({ where: { projectId: roomId }, select: { name: true, folderId: true } }),
    db.wizardDocument.count({ where: { projectId: p.id, kind: "TEASER", savedAt: { not: null } } }),
    getScreeningTemplate(),
  ]);
  const top = (id: string | null): string | null => { let f = folders.find((x) => x.id === id); while (f?.parentId) f = folders.find((x) => x.id === f!.parentId); return f?.id ?? null; };
  const tops = folders.filter((f) => !f.parentId).map((f) => ({ name: f.name, files: files.filter((x) => top(x.folderId) === f.id).length }));
  let openQuestions = 0;
  if (p.screening) {
    const pr = screeningProgress(questionsFor(template, p.country), parseAnswers(p.screening.answers));
    openQuestions = pr.MISSING + pr.PARTIAL + pr.CONFLICT;
  }
  const sprint = p.sprints[0];
  const facts: ReadinessFacts = {
    visibility: p.visibility,
    hasSummary: p.summary.trim().length > 40,
    economics: { totalCapex: p.totalCapex != null, powerStatus: !!p.powerStatus, monthsToPower: p.monthsToPower != null, codDate: !!p.codDate, fundingNeeded: fundingStated(p.fundingNeeded) },
    valueScore: p.valueScore,
    ndaUrl: !!p.ndaUrl,
    teaserSaved: teaser > 0,
    screening: p.screening ? { status: p.screening.status, decision: p.screening.decision, openQuestions } : null,
    folders: tops,
    sprint: sprint ? { stage: sprint.stage, ...sprintProgress(sprint.tasks) } : null,
  };
  return { p, facts, files, folders };
}

async function readinessBody(runId: string, projectId: string, actor: Actor, s: AgentSettings) {
  const { p, facts, files, folders } = await readinessFacts(projectId);
  const checklist = readinessChecklist(facts);
  const scores = { MARKET: gateScore(checklist, "MARKET"), DILIGENCE: gateScore(checklist, "DILIGENCE") };
  const sponsor = p.contact ?? (await db.contact.findFirst({ where: { developerId: p.developerId, isPrimary: true } }));
  const folderName = (id: string | null) => folders.find((f) => f.id === id)?.name ?? "(top level)";
  const prompt = [
    projectFactsText({ ...p, developer: p.developer }, await valuationFacts(p.valuationInputs)),
    `CHECKLIST (computed by the app; Ready to Market ${scores.MARKET}%, Ready for Diligence ${scores.DILIGENCE}%):\n${checklist.map((c) => `- [${c.ok ? "x" : " "}] ${c.label}${c.detail ? ` (${c.detail})` : ""} — gate ${c.gate}`).join("\n")}`,
    p.screening && `SCREENING: ${trimTo(p.screening.summary, 2000)}\nRed flags: ${(JSON.parse(p.screening.redFlags) as string[]).join("; ") || "none"}`,
    `DATA ROOM FILES (${files.length}):\n${files.slice(0, 200).map((f) => `- ${folderName(f.folderId)} / ${f.name}`).join("\n") || "empty"}`,
    `SPONSOR CONTACT: ${sponsor ? `${sponsor.name}${sponsor.email ? ` <${sponsor.email}>` : " (no email on file)"}` : "none on file"}. DEAC sender: ${actor.name}.`,
    "Assess readiness.",
  ].filter(Boolean).join("\n\n");
  const out = await ask<ReadinessOutput>(READINESS_SYSTEM, prompt, READINESS_SCHEMA, "medium");
  const deacGaps = out.gaps.filter((g) => g.owner === "DEAC" && g.priority === "HIGH").slice(0, 3);
  for (const g of deacGaps) {
    await proposeAction({
      runId, agent: "READINESS", dedupeKey: dedupeKey("READINESS", "CREATE_TASK", null, projectId, g.area.toLowerCase().slice(0, 40)), investorId: null, projectId,
      title: `${p.code}: ${g.fix}`.slice(0, 200), reason: g.issue,
      payload: { kind: "CREATE_TASK", subject: `${p.code}: ${g.fix}`.slice(0, 200), body: `${g.area}: ${g.issue}`, dueInDays: 7, assigneeId: actor.id, investorId: null, contactId: null, developerId: p.developerId, projectId },
    }, s);
  }
  if (out.sponsorEmail.needed && sponsor?.email && out.sponsorEmail.body.trim()) {
    await proposeAction({
      runId, agent: "READINESS", dedupeKey: dedupeKey("READINESS", "DRAFT_EMAIL", null, projectId), investorId: null, projectId,
      title: `Email ${sponsor.name}: ${out.sponsorEmail.subject}`, reason: "Documents the sponsor must provide before investors can diligence the listing.",
      payload: { kind: "DRAFT_EMAIL", senderId: actor.id, to: sponsor.email, toName: sponsor.name, cc: [], subject: out.sponsorEmail.subject, body: out.sponsorEmail.body.trim(), recipient: { kind: "CONTACT", id: sponsor.id }, threadId: null, inReplyTo: null },
    }, s);
  }
  return { summary: out.summary, output: { ...out, checklist, scores } };
}

// ---------- Sales Manager ----------

async function managerBody(runId: string, actor: Actor, s: AgentSettings) {
  const rows = await loadPipeline();
  // Tiles with a suggestion still waiting for a person are left alone until it is decided.
  const waiting = new Set((await db.agentAction.findMany({ where: { status: { in: ["PROPOSED", "FAILED"] }, investorId: { not: null } }, select: { investorId: true, projectId: true } })).map((a) => `${a.investorId}:${a.projectId}`));
  const picked = triage(rows.filter((r) => !waiting.has(`${r.investorId}:${r.projectId}`)), s, s.maxInvestors);
  if (!picked.length) return { summary: `Reviewed ${rows.length} open investor tile${rows.length === 1 ? "" : "s"}: nothing needs attention today.`, output: { summary: "", decisions: [], reviewed: rows.length, picked: [] } };

  const out = await ask<ManagerOutput>(MANAGER_SYSTEM, `Follow-up window: ${s.staleDays} days. Today: ${day(new Date())}.\n\n${pipelineDigest(picked)}`, MANAGER_SCHEMA, "medium");
  const pipeline = await getInvestorPipeline();
  const jobs: { agent: AgentKind; investorId?: string; projectId?: string; goal?: string }[] = [];
  for (const d of out.decisions) {
    const hit = picked.find((x) => x.row.interestId === d.tile);
    if (!hit) continue;
    const r = hit.row;
    if (d.moveTo) {
      const st = funnelStages(pipeline, r.dealType);
      const from = st.findIndex((x) => x.value === r.stage), to = st.findIndex((x) => x.value === d.moveTo);
      if (to > from && from >= 0 && !["CLOSED", "PASSED"].includes(d.moveTo)) {
        await proposeAction({
          runId, agent: "SALES_MANAGER", dedupeKey: dedupeKey("SALES_MANAGER", "MOVE_STAGE", r.investorId, r.projectId, d.moveTo), investorId: r.investorId, projectId: r.projectId,
          title: `Move ${r.investorName} on ${r.projectCode} to ${st[to].label}`, reason: d.moveReason || d.assessment,
          payload: { kind: "MOVE_STAGE", interestId: r.interestId, fromStage: r.stage, toStage: d.moveTo, toLabel: st[to].label },
        }, s);
      }
    }
    if (d.research) {
      const last = await latestRun("INVESTOR_INTEL", { investorId: r.investorId });
      if (!last || Date.now() - last.startedAt.getTime() > s.briefDays * 86_400_000) jobs.push({ agent: "INVESTOR_INTEL", investorId: r.investorId });
    }
    if (d.followUp) jobs.push({ agent: "SCHEDULER", investorId: r.investorId, projectId: r.projectId, goal: d.emailGoal });
  }
  // Readiness of the listings being worked, at most once a week each.
  for (const projectId of [...new Set(picked.map((x) => x.row.projectId))]) {
    const last = await latestRun("READINESS", { projectId });
    if (!last || Date.now() - last.startedAt.getTime() > 7 * 86_400_000) jobs.push({ agent: "READINESS", projectId });
  }
  // One Investor Intelligence and one Scheduler run per investor even when they sit on several listings
  // (decisions come most urgent first, so the follow-up keeps the most urgent listing's goal).
  const unique = jobs.filter((j, i) => j.agent === "READINESS" || jobs.findIndex((k) => k.agent === j.agent && k.investorId === j.investorId) === i);
  await pool(unique, 4, async (j) => {
    const child = await startRun({ agent: j.agent, trigger: "DELEGATED", parentId: runId, investorId: j.investorId, projectId: j.projectId, actorId: actor.id, requestedBy: "Sales Manager" });
    await execute(child.id, j.agent, { investorId: j.investorId ?? null, projectId: j.projectId ?? null, goal: j.goal ?? "" }, actor, s);
  });
  const enriched = out.decisions.map((d) => {
    const hit = picked.find((x) => x.row.interestId === d.tile);
    return { ...d, investorId: hit?.row.investorId, investorName: hit?.row.investorName, projectId: hit?.row.projectId, projectCode: hit?.row.projectCode, stageLabel: hit?.row.stageLabel, reasons: hit?.reasons ?? [] };
  });
  return { summary: out.summary, output: { summary: out.summary, decisions: enriched, reviewed: rows.length, delegated: unique.length } };
}

// ---------- Entry points ----------

type Subject = { investorId: string | null; projectId: string | null; goal: string };

async function execute(runId: string, agent: AgentKind, sub: Subject, actor: Actor, s: AgentSettings) {
  await guarded(runId, async () => {
    switch (agent) {
      case "SALES_MANAGER": return managerBody(runId, actor, s);
      case "INVESTOR_INTEL": return intelBody(runId, sub.investorId!, s);
      case "SCHEDULER": return schedulerBody(runId, sub.investorId!, sub.projectId, sub.goal, actor, s);
      case "READINESS": return readinessBody(runId, sub.projectId!, actor, s);
      default: return assertNever(agent);
    }
  });
}

/**
 * Starts an agent: records the run now (so the page shows it working) and returns a function that does the work,
 * for the caller to hand to after(). The team member it works for gets the drafts and tasks.
 */
export async function launchAgent(o: { agent: AgentKind; trigger: RunTrigger; investorId?: string | null; projectId?: string | null; goal?: string; actorId: string | null; requestedBy: string }) {
  const s = await getAgentSettings();
  const actor = await resolveActor(o.actorId, s);
  if (!actor) throw new Error("No team member to work for: pick one under AI Sales Team → Settings.");
  if ((o.agent === "INVESTOR_INTEL" || o.agent === "SCHEDULER") && !o.investorId) throw new Error("Pick an investor.");
  if (o.agent === "READINESS" && !o.projectId) throw new Error("Pick a listing.");
  const run = await startRun({ agent: o.agent, trigger: o.trigger, investorId: o.investorId, projectId: o.projectId, actorId: actor.id, requestedBy: o.requestedBy });
  return { runId: run.id, work: () => execute(run.id, o.agent, { investorId: o.investorId ?? null, projectId: o.projectId ?? null, goal: o.goal ?? "" }, actor, s) };
}
