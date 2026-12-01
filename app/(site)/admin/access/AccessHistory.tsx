import Link from "next/link";
import { db } from "@/lib/db";
import { Badge, Empty } from "@/components/ui";
import { date } from "@/lib/format";
import { eventLabel, isAccessEvent, type AccessEventKind } from "@/lib/login";
import { assertNever } from "@/lib/tasks";

const LIMIT = 500;

type Row = { key: string; at: Date; who: string; email: string; href: string | null; type: "Investor" | "Referral agent"; event: string; tone: "slate" | "green" | "red" | "blue" | "amber"; by: string | null; note: string | null; listing: string | null };

function tone(k: AccessEventKind): Row["tone"] {
  switch (k) {
    case "APPLIED": case "RESUBMITTED": return "amber";
    case "INVITED": case "APPROVED": return "green";
    case "DECLINED": return "red";
    case "INFO_REQUESTED": return "blue";
    default: return assertNever(k);
  }
}

/** Admin → Access Requests → History: investor login decisions (AccessEvent) and referral agent applications, newest first. */
export async function AccessHistory({ q }: { q?: string }) {
  const term = q?.trim();
  const match = term ? { OR: [{ name: { contains: term, mode: "insensitive" as const } }, { email: { contains: term, mode: "insensitive" as const } }] } : {};
  const [events, apps] = await Promise.all([
    db.accessEvent.findMany({ where: { user: match }, include: { user: { select: { name: true, email: true, investorId: true } } }, orderBy: { createdAt: "desc" }, take: LIMIT }),
    db.agentApplication.findMany({ where: match, orderBy: { createdAt: "desc" }, take: LIMIT }),
  ]);
  const reviewers = new Map((await db.user.findMany({ where: { id: { in: apps.map((a) => a.reviewedById).filter((x): x is string => !!x) } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const projects = new Map((await db.project.findMany({ where: { id: { in: events.map((e) => e.projectId).filter((x): x is string => !!x) } }, select: { id: true, code: true } })).map((p) => [p.id, p.code]));

  const rows: Row[] = [
    ...events.filter((e) => isAccessEvent(e.kind)).map((e): Row => {
      const kind = e.kind as AccessEventKind;
      return { key: e.id, at: e.createdAt, who: e.user.name, email: e.user.email, href: e.user.investorId ? `/admin/investors/${e.user.investorId}` : null, type: "Investor", event: eventLabel(kind), tone: tone(kind), by: e.by, note: e.note, listing: e.projectId ? (projects.get(e.projectId) ?? null) : null };
    }),
    ...apps.flatMap((a): Row[] => {
      const base = { who: a.name, email: a.email, href: null, type: "Referral agent" as const, note: null, listing: null };
      const applied: Row = { ...base, key: `${a.id}-applied`, at: a.createdAt, event: "Applied on the website", tone: "amber", by: a.name };
      if (a.status === "PENDING" || !a.reviewedAt) return [applied];
      const approved = a.status === "APPROVED";
      return [applied, { ...base, key: `${a.id}-decided`, at: a.reviewedAt, event: approved ? "Approved" : "Declined", tone: approved ? "green" : "red", by: a.reviewedById ? (reviewers.get(a.reviewedById) ?? null) : null }];
    }),
  ].sort((x, y) => y.at.getTime() - x.at.getTime()).slice(0, LIMIT);

  return (
    <div className="space-y-4">
      <form className="flex gap-2">
        <input type="hidden" name="tab" value="history" />
        <input name="q" defaultValue={term ?? ""} placeholder="Search by name or email" className="input max-w-xs" />
        <button className="btn-ghost">Search</button>
        {term && <Link href="/admin/access?tab=history" className="btn-ghost">Clear</Link>}
      </form>
      {rows.length ? (
        <div className="card overflow-x-auto">
          <table className="w-full">
            <thead className="border-b border-slate-200"><tr><th className="th">When</th><th className="th">Who</th><th className="th">What happened</th><th className="th">By</th><th className="th">Details</th></tr></thead>
            <tbody className="divide-y divide-slate-100">{rows.map((r) => (
              <tr key={r.key} className="align-top">
                <td className="td whitespace-nowrap text-xs text-slate-600">{date(r.at)}</td>
                <td className="td">
                  {r.href ? <Link href={r.href} className="font-medium text-brand-600">{r.who}</Link> : <span className="font-medium">{r.who}</span>}
                  <div className="text-xs text-slate-500">{r.type} · {r.email}</div>
                </td>
                <td className="td"><Badge tone={r.tone}>{r.event}</Badge>{r.listing && <div className="mt-1 text-xs text-slate-500">NDA on {r.listing}</div>}</td>
                <td className="td text-sm">{r.by ?? "—"}</td>
                <td className="td max-w-md whitespace-pre-line text-xs text-slate-600">{r.note ?? ""}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      ) : <Empty>{term ? "Nothing matches." : "No access history yet."}</Empty>}
      <p className="text-xs text-slate-500">Showing the latest {LIMIT} entries. Each investor&apos;s timeline in the Investor CRM also has these steps.</p>
    </div>
  );
}
