// AI Sales Team read-only views: suggestion cards, run status, and each agent's answer.
import Link from "next/link";
import { Badge } from "@/components/ui";
import { LocalTime } from "@/components/LocalTime";
import { ActionDecision, type ActionCardData } from "@/components/SalesTeamControls";
import {
  ACTION_LABEL, ENGAGEMENT_TONE, GATE_LABEL, PRIORITY_TONE, VERDICT_LABEL, VERDICT_TONE, agentInfo, effectiveActionStatus, effectiveRunStatus, isAgentKind, isDecidable, parsePayload,
  type ActionStatus, type CheckItem, type IntelOutput, type ReadinessOutput, type RunStatus, type SchedulerOutput,
} from "@/lib/sales-agents";
import { assertNever } from "@/lib/tasks";

export const RUN_TONE: Record<RunStatus, "blue" | "green" | "red"> = { RUNNING: "blue", DONE: "green", FAILED: "red" };
export const ACTION_TONE: Record<ActionStatus, "amber" | "blue" | "green" | "red" | "slate"> = { PROPOSED: "amber", EXECUTING: "blue", DONE: "green", FAILED: "red", REJECTED: "slate" };
const ACTION_STATUS_LABEL: Record<ActionStatus, string> = { PROPOSED: "Waiting for You", EXECUTING: "Working", DONE: "Done", FAILED: "Failed", REJECTED: "Rejected" };

export function AgentName({ agent }: { agent: string }) {
  if (!isAgentKind(agent)) return <>{agent}</>;
  const a = agentInfo(agent);
  return <span className="whitespace-nowrap">{a.icon} {a.name}</span>;
}

export function RunBadge({ status, startedAt }: { status: string; startedAt: Date }) {
  const s = effectiveRunStatus(status, startedAt);
  return <Badge tone={RUN_TONE[s]}>{s === "RUNNING" ? "Working…" : s === "DONE" ? "Done" : "Failed"}</Badge>;
}

type ActionRow = {
  id: string; agent: string; kind: string; status: string; updatedAt: Date; createdAt: Date; title: string; reason: string; payload: string; result: string | null; error: string | null;
  decidedBy: string | null; investorId: string | null; projectId: string | null; runId: string;
  investor?: { id: string; name: string } | null; project?: { id: string; code: string } | null;
};

/** One suggestion: what, why, about whom, and Approve / Reject while it waits. */
export function ActionCard({ a, names, compact }: { a: ActionRow; names: Map<string, string>; compact?: boolean }) {
  const status = effectiveActionStatus(a.status, a.updatedAt);
  const p = parsePayload(a.payload);
  const result = a.result ? (JSON.parse(a.result) as { url?: string; mailbox?: string; taskId?: string }) : null;
  let data: ActionCardData | null = null;
  if (p && isDecidable(status)) {
    const base = { id: a.id, kind: p.kind, status: status as "PROPOSED" | "FAILED", investorId: a.investorId, projectId: a.projectId, error: status === "FAILED" ? a.error : null };
    switch (p.kind) {
      case "DRAFT_EMAIL": data = { ...base, email: { to: p.toName ? `${p.toName} <${p.to}>` : p.to, subject: p.subject, body: p.body, inThread: !!p.threadId } }; break;
      case "CREATE_TASK": data = { ...base, task: { subject: p.subject, body: p.body, dueInDays: p.dueInDays, assignee: p.assigneeId ? names.get(p.assigneeId) ?? null : "Unassigned" } }; break;
      case "MOVE_STAGE": data = { ...base, move: { toLabel: p.toLabel } }; break;
      default: assertNever(p);
    }
  }
  return (
    <div className={`rounded-lg border p-4 ${status === "PROPOSED" ? "border-amber-200 bg-amber-50/40" : "border-slate-200 bg-white"}`}>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge tone={ACTION_TONE[status]}>{ACTION_STATUS_LABEL[status]}</Badge>
        {p && <Badge tone="purple">{ACTION_LABEL[p.kind]}</Badge>}
        <span className="text-slate-500"><AgentName agent={a.agent} /> · <LocalTime value={a.createdAt} /></span>
        {a.investor && <Link href={`/admin/investors/${a.investor.id}`} className="text-brand-600">{a.investor.name}</Link>}
        {a.project && <Link href={`/admin/projects/${a.project.id}`} className="font-mono text-brand-600">{a.project.code}</Link>}
      </div>
      <div className="mt-2 font-medium text-slate-900">{a.title}</div>
      {a.reason && !compact && <p className="mt-1 text-sm text-slate-600">{a.reason}</p>}
      {data && <ActionDecision a={data} />}
      {status === "DONE" && (
        <p className="mt-2 text-xs text-slate-500">
          {a.decidedBy === "Automatic" ? "Done automatically" : `Approved by ${a.decidedBy}`}
          {result?.url && <> · <a href={result.url} target="_blank" rel="noreferrer" className="text-brand-600">Open draft in Gmail ↗</a></>}
          {result?.taskId && a.investorId && <> · <Link href={`/admin/investors/${a.investorId}?tab=tasks`} className="text-brand-600">See task</Link></>}
        </p>
      )}
      {status === "REJECTED" && <p className="mt-2 text-xs text-slate-500">Rejected by {a.decidedBy}</p>}
    </div>
  );
}

const List = ({ title, items }: { title: string; items: string[] }) => items.length ? (
  <div>
    <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</div>
    <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-slate-700">{items.map((x, i) => <li key={i}>{x}</li>)}</ul>
  </div>
) : null;

export function IntelBrief({ o, compact }: { o: IntelOutput & { webSources?: { title: string; url: string }[] }; compact?: boolean }) {
  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2"><Badge tone={ENGAGEMENT_TONE[o.engagement]}>{o.engagement === "HOT" ? "Hot" : o.engagement === "WARM" ? "Warm" : "Cold"}</Badge><span className="text-slate-600">{o.engagementWhy}</span></div>
      <p className="text-slate-800">{o.summary}</p>
      <div className="rounded-lg bg-brand-50 p-3 text-brand-900"><span className="font-semibold">Next best action:</span> {o.nextBestAction}</div>
      {!compact && <p className="text-slate-700">{o.profile}</p>}
      {o.mandateFit.length > 0 && (
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Mandate Fit</div>
          <ul className="mt-1 space-y-1">{o.mandateFit.map((m, i) => <li key={i} className="flex gap-2"><Badge tone={m.fit === "HIGH" ? "green" : m.fit === "MEDIUM" ? "amber" : "slate"}>{m.listing}</Badge><span className="text-slate-700">{m.why}</span></li>)}</ul>
        </div>
      )}
      <List title="Buying Signals" items={o.buyingSignals} />
      <List title="Concerns" items={o.concerns} />
      {!compact && <List title="Open Questions" items={o.openQuestions} />}
      {!compact && !!o.webSources?.length && <List title="Web Sources" items={o.webSources.map((w) => `${w.title} — ${w.url}`)} />}
    </div>
  );
}

export function SchedulerResult({ o }: { o: SchedulerOutput & { inThread?: boolean } }) {
  return (
    <div className="space-y-2 text-sm">
      <p className="text-slate-800">{o.summary}</p>
      <p className="text-slate-600">{o.needsEmail ? `Wrote an email${o.inThread ? " in the existing Gmail conversation" : ""}: “${o.subject}”.` : "No email needed right now."} {o.needsTask ? `Follow-up task: ${o.taskTitle} (in ${o.taskDueInDays} days).` : ""}</p>
      {o.meeting.propose && <p className="text-slate-600">Suggested meeting: {o.meeting.purpose} ({o.meeting.minutes} min).</p>}
    </div>
  );
}

export function Checklist({ items }: { items: CheckItem[] }) {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {(["MARKET", "DILIGENCE"] as const).map((g) => (
        <div key={g}>
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{GATE_LABEL[g]}</div>
          <ul className="mt-1 space-y-1 text-sm">{items.filter((i) => i.gate === g).map((i) => (
            <li key={i.label} className="flex items-start gap-2"><span className={i.ok ? "text-emerald-600" : "text-slate-400"}>{i.ok ? "✓" : "○"}</span><span className={i.ok ? "text-slate-700" : "text-slate-900"}>{i.label}{i.detail && <span className="text-slate-500"> · {i.detail}</span>}</span></li>
          ))}</ul>
        </div>
      ))}
    </div>
  );
}

export function ReadinessResult({ o, compact }: { o: ReadinessOutput; compact?: boolean }) {
  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap gap-2">
        <Badge tone={VERDICT_TONE[o.market]}>{GATE_LABEL.MARKET}: {VERDICT_LABEL[o.market]}{o.scores ? ` · ${o.scores.MARKET}%` : ""}</Badge>
        <Badge tone={VERDICT_TONE[o.diligence]}>{GATE_LABEL.DILIGENCE}: {VERDICT_LABEL[o.diligence]}{o.scores ? ` · ${o.scores.DILIGENCE}%` : ""}</Badge>
      </div>
      <p className="text-slate-800">{o.summary}</p>
      {o.gaps.length > 0 && (
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Gaps</div>
          <ul className="mt-1 space-y-1.5">{o.gaps.slice(0, compact ? 4 : 50).map((g, i) => (
            <li key={i} className="flex flex-wrap items-start gap-2"><Badge tone={PRIORITY_TONE[g.priority]}>{g.priority.toLowerCase()}</Badge><Badge tone={g.owner === "SPONSOR" ? "purple" : "blue"}>{g.owner === "SPONSOR" ? "Sponsor" : "DEAC"}</Badge><span className="text-slate-700"><span className="font-medium">{g.area}:</span> {g.issue} <span className="text-slate-500">Fix: {g.fix}</span></span></li>
          ))}</ul>
        </div>
      )}
      {!compact && o.checklist && <Checklist items={o.checklist} />}
      {!compact && <List title="Questions Investors Will Likely Ask" items={o.likelyInvestorQuestions} />}
    </div>
  );
}

type Decision = { tile: string; priority: "HIGH" | "MEDIUM" | "LOW"; assessment: string; nextStep: string; followUp: boolean; research: boolean; moveTo: string; investorId?: string; investorName?: string; projectId?: string; projectCode?: string; stageLabel?: string; reasons: string[] };

export function ManagerResult({ o }: { o: { summary: string; decisions: Decision[]; reviewed?: number; delegated?: number } }) {
  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-800">{o.summary}</p>
      {o.reviewed != null && <p className="text-xs text-slate-500">Reviewed {o.reviewed} open investor tiles · worked {o.decisions.length} · handed {o.delegated ?? 0} job{o.delegated === 1 ? "" : "s"} to the team</p>}
      <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
        {o.decisions.map((d) => (
          <li key={d.tile} className="p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={PRIORITY_TONE[d.priority]}>{d.priority.toLowerCase()}</Badge>
              {d.investorId ? <Link href={`/admin/investors/${d.investorId}`} className="font-medium text-brand-700">{d.investorName}</Link> : <span className="font-medium">Tile {d.tile}</span>}
              {d.projectCode && <Link href={`/admin/projects/${d.projectId}`} className="font-mono text-xs text-brand-600">{d.projectCode}</Link>}
              {d.stageLabel && <Badge>{d.stageLabel}</Badge>}
              {d.research && <Badge tone="blue">→ Investor Intelligence</Badge>}
              {d.followUp && <Badge tone="blue">→ Scheduler</Badge>}
            </div>
            <p className="mt-1 text-slate-700">{d.assessment}</p>
            <p className="mt-0.5 text-slate-600"><span className="font-medium">Next:</span> {d.nextStep}</p>
            {d.reasons.length > 0 && <p className="mt-0.5 text-xs text-slate-500">Picked because: {d.reasons.join(" · ")}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** An agent's stored answer, drawn for its kind. */
export function RunOutput({ agent, output, compact }: { agent: string; output: string; compact?: boolean }) {
  let o: unknown;
  try { o = JSON.parse(output); } catch { return null; }
  if (!isAgentKind(agent) || !o || typeof o !== "object" || !("summary" in o)) return null;
  switch (agent) {
    case "SALES_MANAGER": return <ManagerResult o={o as Parameters<typeof ManagerResult>[0]["o"]} />;
    case "INVESTOR_INTEL": return <IntelBrief o={o as IntelOutput} compact={compact} />;
    case "SCHEDULER": return <SchedulerResult o={o as SchedulerOutput} />;
    case "READINESS": return <ReadinessResult o={o as ReadinessOutput} compact={compact} />;
    default: return assertNever(agent);
  }
}
