import Link from "next/link";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { importerEnabled } from "@/lib/extract";
import { canDraft } from "@/lib/gmail";
import { AGENTS, effectiveActionStatus, effectiveRunStatus, TRIGGER_LABEL, type RunTrigger } from "@/lib/sales-agents";
import { getAgentSettings, resolveActor } from "@/lib/sales-agents-db";
import { Empty, PageHeader, Section, Stat } from "@/components/ui";
import { LocalTime } from "@/components/LocalTime";
import { AgentRunButton, AutoRefresh } from "@/components/SalesTeamControls";
import { ActionCard, AgentName, RunBadge, RunOutput } from "@/components/SalesTeamViews";

export const dynamic = "force-dynamic";
export const maxDuration = 300; // "Run Sales Manager Now" works after the action responds

const WEEK = 7 * 86_400_000;

export default async function SalesTeamDashboard() {
  const me = await requireAdmin();
  const weekAgo = new Date(Date.now() - WEEK);
  const settings = await getAgentSettings();
  const [actor, open, recentActions, runs, weekRuns, weekDone, team] = await Promise.all([
    resolveActor(me.id, settings),
    db.agentAction.findMany({ where: { status: { in: ["PROPOSED", "FAILED", "EXECUTING"] } }, orderBy: { createdAt: "desc" }, take: 60, include: { investor: { select: { id: true, name: true } }, project: { select: { id: true, code: true } } } }),
    db.agentAction.findMany({ where: { status: { in: ["DONE", "REJECTED"] } }, orderBy: { updatedAt: "desc" }, take: 12, include: { investor: { select: { id: true, name: true } }, project: { select: { id: true, code: true } } } }),
    db.agentRun.findMany({ orderBy: { startedAt: "desc" }, take: 40, include: { investor: { select: { id: true, name: true } }, project: { select: { id: true, code: true } }, _count: { select: { actions: true, children: true } } } }),
    db.agentRun.groupBy({ by: ["agent", "status"], where: { startedAt: { gt: weekAgo } }, _count: true }),
    db.agentAction.groupBy({ by: ["kind"], where: { status: "DONE", updatedAt: { gt: weekAgo } }, _count: true }),
    db.user.findMany({ where: { role: { in: ["ADMIN", "AGENT"] } }, select: { id: true, name: true } }),
  ]);
  const names = new Map(team.map((u) => [u.id, u.name]));
  const waiting = open.filter((a) => effectiveActionStatus(a.status, a.updatedAt) !== "EXECUTING");
  const working = runs.some((r) => effectiveRunStatus(r.status, r.startedAt) === "RUNNING");
  const lastManager = runs.find((r) => r.agent === "SALES_MANAGER" && r.status === "DONE");
  const gmail = actor ? await db.gmailAccount.findUnique({ where: { userId: actor.id }, select: { email: true, scope: true } }) : null;
  const done = (kind: string) => weekDone.find((d) => d.kind === kind)?._count ?? 0;
  const weekCount = (agent: string, status?: string) => weekRuns.filter((r) => r.agent === agent && (!status || r.status === status)).reduce((s, r) => s + r._count, 0);

  const warnings = [
    !importerEnabled() && <>The agents need an Anthropic API key: add <code>ANTHROPIC_API_KEY</code> in Vercel, then redeploy.</>,
    !gmail && <>Drafts go to your Gmail, which isn&apos;t linked yet. <Link href="/admin/account" className="font-semibold underline">Link Gmail</Link> under My Account.</>,
    gmail && !canDraft(gmail.scope) && <>{gmail.email} was linked before drafts were allowed. <Link href="/admin/account" className="font-semibold underline">Link Gmail again</Link> and accept the new permission so the agents can save drafts.</>,
  ].filter(Boolean);

  return (
    <div className="space-y-6">
      <AutoRefresh active={working} />
      <PageHeader
        title="AI Sales Team"
        subtitle="Your Sales Manager agent reviews the investor pipeline, hands work to its team, and leaves drafts in your Gmail. Nothing is sent and no investor moves on the board without you."
        action={<div className="flex items-start gap-2"><Link href="/admin/sales-team/settings" className="btn-ghost">Settings</Link><AgentRunButton agent="SALES_MANAGER" label="Run Sales Manager Now" busy={runs.some((r) => r.agent === "SALES_MANAGER" && effectiveRunStatus(r.status, r.startedAt) === "RUNNING")} /></div>}
      />
      {warnings.map((w, i) => <p key={i} className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">{w}</p>)}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Waiting for You" value={waiting.length} sub="Suggestions to approve or reject" />
        <Stat label="Gmail Drafts" value={done("DRAFT_EMAIL")} sub="Saved this week, ready to send" />
        <Stat label="Tasks Created" value={done("CREATE_TASK")} sub={`Board moves approved: ${done("MOVE_STAGE")}`} />
        <Stat label="Agent Runs" value={weekRuns.reduce((s, r) => s + r._count, 0)} sub={`This week · ${weekRuns.filter((r) => r.status === "FAILED").reduce((s, r) => s + r._count, 0)} failed`} />
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {AGENTS.map((a) => {
          const last = runs.find((r) => r.agent === a.value);
          return (
            <div key={a.value} className="card flex flex-col p-4">
              <div className="flex items-center gap-2"><span className="text-2xl" aria-hidden>{a.icon}</span><h2 className="font-semibold">{a.name}</h2></div>
              <p className="mt-2 flex-1 text-sm text-slate-600">{a.role}</p>
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                {last ? <><RunBadge status={last.status} startedAt={last.startedAt} /> <span>Last run <LocalTime value={last.startedAt} /></span></> : <span>Not run yet</span>}
              </div>
              <div className="mt-1 text-xs text-slate-500">
                {weekCount(a.value)} run{weekCount(a.value) === 1 ? "" : "s"} this week
                {a.value === "SALES_MANAGER" && <> · {settings.nightly ? "runs every morning" : "nightly runs off"}</>}
              </div>
            </div>
          );
        })}
      </div>

      <Section title={`Waiting for You (${waiting.length})`}>
        {waiting.length ? (
          <div className="space-y-3">{waiting.map((a) => <ActionCard key={a.id} a={a} names={names} />)}</div>
        ) : <Empty>Nothing to approve. Drafts the agents save go straight to your Gmail{settings.autoDrafts ? "" : " after you approve them"}; board moves always wait here.</Empty>}
      </Section>

      {lastManager && (
        <Section title="Latest Pipeline Review" action={<Link href={`/admin/sales-team/runs/${lastManager.id}`} className="text-sm text-brand-600">Details →</Link>}>
          <p className="mb-3 text-xs text-slate-500"><LocalTime value={lastManager.startedAt} /> · {TRIGGER_LABEL[lastManager.trigger as RunTrigger] ?? lastManager.trigger}</p>
          <RunOutput agent="SALES_MANAGER" output={lastManager.output} />
        </Section>
      )}

      <Section title="Activity Log">
        {runs.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase tracking-wide text-slate-500">
                <tr><th className="py-2 pr-3">Agent</th><th className="pr-3">About</th><th className="pr-3">Started By</th><th className="pr-3">Status</th><th className="pr-3">When</th><th className="pr-3">Result</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {runs.map((r) => (
                  <tr key={r.id} className="align-top">
                    <td className="py-2 pr-3">{r.parentId && <span className="text-slate-400">↳ </span>}<Link href={`/admin/sales-team/runs/${r.id}`} className="text-brand-700 hover:underline"><AgentName agent={r.agent} /></Link></td>
                    <td className="pr-3">{r.investor ? <Link href={`/admin/investors/${r.investor.id}`} className="text-brand-600">{r.investor.name}</Link> : r.project ? <Link href={`/admin/projects/${r.project.id}`} className="font-mono text-brand-600">{r.project.code}</Link> : <span className="text-slate-500">Pipeline</span>}{r.investor && r.project && <span className="font-mono text-xs text-slate-500"> · {r.project.code}</span>}</td>
                    <td className="pr-3 text-slate-600">{r.trigger === "MANUAL" ? r.requestedBy : TRIGGER_LABEL[r.trigger as RunTrigger] ?? r.trigger}</td>
                    <td className="pr-3"><RunBadge status={r.status} startedAt={r.startedAt} /></td>
                    <td className="whitespace-nowrap pr-3 text-slate-600"><LocalTime value={r.startedAt} /></td>
                    <td className="max-w-md pr-3 text-slate-600">{r.error ? <span className="text-red-700">{r.error}</span> : r.summary.slice(0, 220) || "—"}{(r._count.actions > 0 || r._count.children > 0) && <span className="text-xs text-slate-500"> · {[r._count.children && `${r._count.children} handed off`, r._count.actions && `${r._count.actions} suggestion${r._count.actions === 1 ? "" : "s"}`].filter(Boolean).join(", ")}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <Empty>No runs yet. Click Run Sales Manager Now, or run an agent from an investor or listing page.</Empty>}
      </Section>

      {recentActions.length > 0 && (
        <Section title="Recently Decided">
          <div className="space-y-3">{recentActions.map((a) => <ActionCard key={a.id} a={a} names={names} compact />)}</div>
        </Section>
      )}
    </div>
  );
}
