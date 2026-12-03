// AI Sales Team cards on the investor record and the listing page: latest result, open suggestions, and run buttons.
import Link from "next/link";
import { db } from "@/lib/db";
import { effectiveRunStatus } from "@/lib/sales-agents";
import { LocalTime } from "@/components/LocalTime";
import { AgentRunButton, AutoRefresh } from "@/components/SalesTeamControls";
import { ActionCard, RunBadge, RunOutput } from "@/components/SalesTeamViews";

const OPEN = ["PROPOSED", "FAILED", "EXECUTING"];

async function names() {
  const team = await db.user.findMany({ where: { role: { in: ["ADMIN", "AGENT"] } }, select: { id: true, name: true } });
  return new Map(team.map((u) => [u.id, u.name]));
}

export async function AiInvestorCard({ investorId, firstName }: { investorId: string; firstName: string }) {
  const [brief, latest, open, n] = await Promise.all([
    db.agentRun.findFirst({ where: { agent: "INVESTOR_INTEL", investorId, status: "DONE" }, orderBy: { startedAt: "desc" } }),
    db.agentRun.findMany({ where: { investorId, agent: { in: ["INVESTOR_INTEL", "SCHEDULER"] } }, orderBy: { startedAt: "desc" }, take: 2 }),
    db.agentAction.findMany({ where: { investorId, status: { in: OPEN } }, orderBy: { createdAt: "desc" }, include: { investor: { select: { id: true, name: true } }, project: { select: { id: true, code: true } } } }),
    names(),
  ]);
  const running = (agent: string) => latest.some((r) => r.agent === agent && effectiveRunStatus(r.status, r.startedAt) === "RUNNING");
  const failed = latest.find((r) => effectiveRunStatus(r.status, r.startedAt) === "FAILED" && (!brief || r.startedAt > brief.startedAt));
  return (
    <section className="card p-4" id="ai-brief">
      <AutoRefresh active={running("INVESTOR_INTEL") || running("SCHEDULER")} />
      <h2 className="mb-2 flex items-center justify-between gap-2 text-sm font-semibold"><span>🔎 AI Investor Brief</span><Link href="/admin/sales-team" className="text-xs font-normal text-brand-600">AI Sales Team</Link></h2>
      {brief ? (
        <>
          <p className="mb-2 text-xs text-slate-500">Updated <LocalTime value={brief.startedAt} /> · <Link href={`/admin/sales-team/runs/${brief.id}`} className="text-brand-600">Full brief</Link></p>
          <RunOutput agent="INVESTOR_INTEL" output={brief.output} compact />
        </>
      ) : <p className="text-sm text-slate-500">No brief yet. The Investor Intelligence agent reads {firstName}&apos;s record, emails, notes and marketplace activity and writes one.</p>}
      {failed && <p className="mt-2 rounded bg-red-50 p-2 text-xs text-red-700"><RunBadge status={failed.status} startedAt={failed.startedAt} /> {failed.error ?? "Stopped before it finished."}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <AgentRunButton agent="INVESTOR_INTEL" investorId={investorId} label={brief ? "Refresh Brief" : "Research Investor"} className="btn-ghost" busy={running("INVESTOR_INTEL")} />
        <AgentRunButton agent="SCHEDULER" investorId={investorId} label="Draft Follow-Up" className="btn-ghost" busy={running("SCHEDULER")} />
      </div>
      {open.length > 0 && <div className="mt-3 space-y-2">{open.map((a) => <ActionCard key={a.id} a={a} names={n} compact />)}</div>}
    </section>
  );
}

export async function AiReadinessCard({ projectId, code }: { projectId: string; code: string }) {
  const [last, done, open, n] = await Promise.all([
    db.agentRun.findFirst({ where: { agent: "READINESS", projectId }, orderBy: { startedAt: "desc" } }),
    db.agentRun.findFirst({ where: { agent: "READINESS", projectId, status: "DONE" }, orderBy: { startedAt: "desc" } }),
    db.agentAction.findMany({ where: { projectId, investorId: null, status: { in: OPEN } }, orderBy: { createdAt: "desc" }, include: { investor: { select: { id: true, name: true } }, project: { select: { id: true, code: true } } } }),
    names(),
  ]);
  const status = last ? effectiveRunStatus(last.status, last.startedAt) : null;
  return (
    <section className="card p-5" id="readiness">
      <AutoRefresh active={status === "RUNNING"} />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">✅ Project Readiness</h2>
        <div className="flex items-center gap-3">
          {done && <Link href={`/admin/sales-team/runs/${done.id}`} className="text-sm text-brand-600">Full report</Link>}
          <AgentRunButton agent="READINESS" projectId={projectId} label={done ? "Check Again" : "Check Readiness"} className="btn-ghost" busy={status === "RUNNING"} />
        </div>
      </div>
      {status === "FAILED" && <p className="mb-3 rounded bg-red-50 p-2 text-sm text-red-700">Last check failed: {last?.error ?? "it stopped before it finished."}</p>}
      {done ? (
        <>
          <p className="mb-2 text-xs text-slate-500">Checked <LocalTime value={done.startedAt} /></p>
          <RunOutput agent="READINESS" output={done.output} compact />
        </>
      ) : <p className="text-sm text-slate-500">The Project Readiness agent checks {code}&apos;s data room, economics, valuation, screening and sprint, and tells you whether it is ready to market and ready for investor diligence, with the gaps to close.</p>}
      {open.length > 0 && <div className="mt-3 space-y-2">{open.map((a) => <ActionCard key={a.id} a={a} names={n} compact />)}</div>}
    </section>
  );
}
