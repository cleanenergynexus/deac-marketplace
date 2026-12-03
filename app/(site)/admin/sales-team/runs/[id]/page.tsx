import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { agentInfo, effectiveRunStatus, isAgentKind, TRIGGER_LABEL, type RunTrigger } from "@/lib/sales-agents";
import { PageHeader, Section } from "@/components/ui";
import { LocalTime } from "@/components/LocalTime";
import { AutoRefresh } from "@/components/SalesTeamControls";
import { ActionCard, AgentName, RunBadge, RunOutput } from "@/components/SalesTeamViews";

export const dynamic = "force-dynamic";

export default async function AgentRunPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdmin();
  const { id } = await params;
  const run = await db.agentRun.findUnique({
    where: { id },
    include: {
      investor: { select: { id: true, name: true } }, project: { select: { id: true, code: true, title: true } },
      parent: { select: { id: true, agent: true } },
      children: { orderBy: { startedAt: "asc" }, include: { investor: { select: { id: true, name: true } }, project: { select: { id: true, code: true } } } },
      actions: { orderBy: { createdAt: "asc" }, include: { investor: { select: { id: true, name: true } }, project: { select: { id: true, code: true } } } },
    },
  });
  if (!run) notFound();
  const team = await db.user.findMany({ where: { role: { in: ["ADMIN", "AGENT"] } }, select: { id: true, name: true } });
  const names = new Map(team.map((u) => [u.id, u.name]));
  const status = effectiveRunStatus(run.status, run.startedAt);
  const busy = status === "RUNNING" || run.children.some((c) => effectiveRunStatus(c.status, c.startedAt) === "RUNNING");
  const title = isAgentKind(run.agent) ? agentInfo(run.agent).name : run.agent;
  const secs = run.finishedAt ? Math.round((run.finishedAt.getTime() - run.startedAt.getTime()) / 1000) : null;
  return (
    <div className="space-y-6">
      <AutoRefresh active={busy} />
      <Link href="/admin/sales-team" className="text-sm text-brand-600">← AI Sales Team</Link>
      <PageHeader
        title={`${title} Run`}
        subtitle={<span className="flex flex-wrap items-center gap-2"><RunBadge status={run.status} startedAt={run.startedAt} /> <LocalTime value={run.startedAt} /> · {run.trigger === "MANUAL" ? `Run by ${run.requestedBy}` : TRIGGER_LABEL[run.trigger as RunTrigger]}{secs != null && ` · ${secs}s`}
          {run.investor && <> · <Link href={`/admin/investors/${run.investor.id}`} className="text-brand-600">{run.investor.name}</Link></>}
          {run.project && <> · <Link href={`/admin/projects/${run.project.id}`} className="text-brand-600">{run.project.code} {run.project.title}</Link></>}
          {run.parent && <> · handed over by <Link href={`/admin/sales-team/runs/${run.parent.id}`} className="text-brand-600"><AgentName agent={run.parent.agent} /></Link></>}</span>}
      />
      {status === "RUNNING" && <p className="rounded-lg bg-brand-50 p-3 text-sm text-brand-900">Working… this page updates on its own.</p>}
      {status === "FAILED" && <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{run.error ?? "The run stopped before it finished (it took longer than the server allows). Run it again."}</p>}
      {status === "DONE" && <Section title="Result"><RunOutput agent={run.agent} output={run.output} /></Section>}
      {run.children.length > 0 && (
        <Section title="Handed to the Team">
          <ul className="divide-y divide-slate-100">
            {run.children.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                <Link href={`/admin/sales-team/runs/${c.id}`} className="font-medium text-brand-700"><AgentName agent={c.agent} /></Link>
                <span className="text-slate-600">{c.investor?.name ?? c.project?.code}{c.investor && c.project ? ` · ${c.project.code}` : ""}</span>
                <RunBadge status={c.status} startedAt={c.startedAt} />
                <span className="text-slate-500">{c.error ?? c.summary.slice(0, 200)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {run.actions.length > 0 && (
        <Section title="Suggestions">
          <div className="space-y-3">{run.actions.map((a) => <ActionCard key={a.id} a={a} names={names} />)}</div>
        </Section>
      )}
    </div>
  );
}
