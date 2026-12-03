"use client";
// AI Sales Team buttons and the approval card. Each form is disabled from click until the server answers.
import { useActionState, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { approveAgentAction, rejectAgentAction, runAgentNow } from "@/app/actions/sales-agents";

/** Starts one agent ("Run Now", "Research Investor", "Check Readiness"…). */
export function AgentRunButton({ agent, label, investorId, projectId, goal, className = "btn", busy }: { agent: string; label: string; investorId?: string; projectId?: string; goal?: string; className?: string; busy?: boolean }) {
  const [state, action, pending] = useActionState(runAgentNow, undefined);
  return (
    <form action={action} className="inline-flex flex-col items-start gap-1">
      <input type="hidden" name="agent" value={agent} />
      {investorId && <input type="hidden" name="investorId" value={investorId} />}
      {projectId && <input type="hidden" name="projectId" value={projectId} />}
      {goal && <input type="hidden" name="goal" value={goal} />}
      <button className={className} disabled={pending || busy} data-track={`agent-run-${agent.toLowerCase()}`}>{pending ? "Starting…" : busy ? "Working…" : label}</button>
      {state?.error && <span className="text-xs text-red-700">{state.error}</span>}
    </form>
  );
}

/**
 * While an agent works, re-reads the page every few seconds. The timer belongs to this component: it stops on unmount,
 * when `active` turns false, and after `maxMs` (a run that never finishes reads as failed by then anyway).
 */
export function AutoRefresh({ active, everyMs = 5000, maxMs = 16 * 60 * 1000 }: { active: boolean; everyMs?: number; maxMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const started = Date.now();
    const t = setInterval(() => {
      if (document.visibilityState !== "visible") return; // a hidden tab catches up when it comes back
      if (Date.now() - started > maxMs) return clearInterval(t);
      router.refresh();
    }, everyMs);
    return () => clearInterval(t);
  }, [active, everyMs, maxMs, router]);
  return null;
}

export type ActionCardData = {
  id: string;
  kind: "DRAFT_EMAIL" | "CREATE_TASK" | "MOVE_STAGE";
  status: "PROPOSED" | "FAILED";
  investorId: string | null;
  projectId: string | null;
  email?: { to: string; subject: string; body: string; inThread: boolean };
  task?: { subject: string; body: string; dueInDays: number | null; assignee: string | null };
  move?: { toLabel: string };
  error: string | null;
};

/** Approve / Reject for one suggestion. Drafts can be edited before they go to Gmail. */
export function ActionDecision({ a }: { a: ActionCardData }) {
  const [state, approve, pending] = useActionState(approveAgentAction, undefined);
  const [editing, setEditing] = useState(false);
  const hidden = (
    <>
      <input type="hidden" name="id" value={a.id} />
      {a.investorId && <input type="hidden" name="investorId" value={a.investorId} />}
      {a.projectId && <input type="hidden" name="projectId" value={a.projectId} />}
    </>
  );
  const approveLabel = a.status === "FAILED" ? "Retry" : a.kind === "DRAFT_EMAIL" ? "Save Draft to Gmail" : a.kind === "CREATE_TASK" ? "Create Task" : `Move to ${a.move?.toLabel ?? "Stage"}`;
  return (
    <div className="mt-3 space-y-3">
      {a.email && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
          <div className="text-xs text-slate-500">To {a.email.to}{a.email.inThread ? " · reply in the same Gmail conversation" : ""}</div>
          {editing ? (
            <div className="mt-2 space-y-2">
              <input name="subject" form={`approve-${a.id}`} defaultValue={a.email.subject} className="input" aria-label="Subject" />
              <textarea name="body" form={`approve-${a.id}`} defaultValue={a.email.body} rows={9} className="input font-sans" aria-label="Email" />
            </div>
          ) : (
            <>
              <div className="mt-1 font-semibold">{a.email.subject}</div>
              <p className="mt-1 whitespace-pre-wrap text-slate-700">{a.email.body}</p>
            </>
          )}
        </div>
      )}
      {a.task && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
          {a.task.body && <p className="whitespace-pre-wrap text-slate-700">{a.task.body}</p>}
          <div className="mt-1 text-xs text-slate-500">{[a.task.assignee && `For ${a.task.assignee}`, a.task.dueInDays != null && `due in ${a.task.dueInDays} day${a.task.dueInDays === 1 ? "" : "s"}`].filter(Boolean).join(" · ")}</div>
        </div>
      )}
      {a.error && <p className="rounded bg-red-50 p-2 text-sm text-red-700">Last try failed: {a.error}</p>}
      {state?.error && <p className="rounded bg-red-50 p-2 text-sm text-red-700">{state.error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <form id={`approve-${a.id}`} action={approve}>
          {hidden}
          <button className="btn" disabled={pending} data-track="agent-approve">{pending ? "Working…" : approveLabel}</button>
        </form>
        {a.email && !editing && <button type="button" className="btn-ghost" onClick={() => setEditing(true)} disabled={pending}>Edit</button>}
        <form action={rejectAgentAction}>
          {hidden}
          <button className="btn-ghost" disabled={pending} data-track="agent-reject">Reject</button>
        </form>
      </div>
    </div>
  );
}
