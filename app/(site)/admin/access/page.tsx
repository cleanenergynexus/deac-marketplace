import Link from "next/link";
import { formatPhone } from "@/lib/phone";
import { db } from "@/lib/db";
import { setInvestorStage } from "@/app/actions/admin";
import { PageHeader, Empty, Section } from "@/components/ui";
import { ActionForm } from "@/components/ActionForm";
import { ConfirmButton } from "@/components/ConfirmButton";
import { approveAgentApplication, declineAgentApplication } from "@/app/actions/agents-admin";
import { agentFocusLabel } from "@/lib/agents";
import { requireAdmin } from "@/lib/auth";
import { staffLevel } from "@/lib/tasks";
import { usd, date } from "@/lib/format";
import { dealTypeLabel } from "@/lib/constants";
import { marketSummary } from "@/lib/regions";
import { RequestInfoButton } from "@/components/RequestInfoButton";
import { AccessHistory } from "./AccessHistory";

export const dynamic = "force-dynamic";

const TABS = [
  { value: "waiting", label: "Waiting" },
  { value: "history", label: "History" },
] as const;

export default async function AccessRequests({ searchParams }: { searchParams: Promise<{ tab?: string; q?: string }> }) {
  const sp = await searchParams;
  const tab = sp.tab === "history" ? "history" : "waiting";
  const me = await requireAdmin();
  const isAdmin = staffLevel(me.staffLevel) === "ADMIN";
  const nav = (
    <nav className="mb-6 flex gap-1 border-b border-slate-200">
      {TABS.map((t) => (
        <Link key={t.value} href={t.value === "waiting" ? "/admin/access" : "/admin/access?tab=history"} className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${t.value === tab ? "border-brand-600 text-brand-700" : "border-transparent text-slate-500 hover:text-slate-800"}`}>{t.label}</Link>
      ))}
    </nav>
  );
  if (tab === "history")
    return (
      <div>
        <PageHeader title="Access Requests" subtitle="Every application, invite, approval, decline and request for more information, newest first." />
        {nav}
        <AccessHistory q={sp.q} />
      </div>
    );
  const [pending, onHold, agentApps, partners] = await Promise.all([
    db.user.findMany({ where: { role: "INVESTOR", status: "PENDING" }, include: { investor: true, accessEvents: { where: { kind: "RESUBMITTED" }, orderBy: { createdAt: "desc" }, take: 1 } }, orderBy: { createdAt: "asc" } }),
    db.user.findMany({ where: { role: "INVESTOR", status: "INFO_REQUESTED" }, include: { investor: true, accessEvents: { where: { kind: "INFO_REQUESTED" }, orderBy: { createdAt: "desc" }, take: 1 } }, orderBy: { createdAt: "asc" } }),
    db.agentApplication.findMany({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" } }),
    db.user.findMany({ where: { role: "ADMIN" }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const decide = (investorId: string) => (
    <>
      <form action={setInvestorStage}><input type="hidden" name="id" value={investorId} /><input type="hidden" name="stage" value="APPROVED" /><button className="btn">Approve</button></form>
      <form action={setInvestorStage}><input type="hidden" name="id" value={investorId} /><input type="hidden" name="stage" value="DECLINED" /><button className="btn-danger">Decline</button></form>
    </>
  );
  return (
    <div className="space-y-8">
      <div>
      <PageHeader title="Access Requests" subtitle="Investors and referral agents who applied through the website. Approving an investor unlocks the private portfolio for them." />
      {nav}
      {pending.length ? (
        <div className="space-y-4">
          {pending.map(({ id, investor: i, createdAt, accessEvents: [answer] }) =>
            i ? (
              <div key={id} className="card p-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <Link href={`/admin/investors/${i.id}`} className="text-lg font-semibold text-brand-600">{i.name}</Link>
                    <div className="text-sm text-slate-600">{[[i.title, i.firm].filter(Boolean).join(", "), i.email, formatPhone(i.phone)].filter(Boolean).join(" · ")}</div>
                    <div className="mt-1 text-xs text-slate-500">Applied {date(createdAt)}{i.source ? ` · via ${i.source}` : ""}</div>
                  </div>
                  <div className="flex gap-2">
                    {decide(i.id)}
                    <RequestInfoButton investorId={i.id} name={i.name} />
                  </div>
                </div>
                {answer?.note && <div className="mt-3 rounded bg-blue-50 p-3 text-sm text-blue-950"><div className="text-xs font-semibold text-blue-800">Answered your request for more information on {date(answer.createdAt)}</div><p className="mt-1 whitespace-pre-line">{answer.note}</p></div>}
                <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-4">
                  <div><dt className="text-xs text-slate-500">Type</dt><dd>{i.investorType ?? "—"}</dd></div>
                  <div><dt className="text-xs text-slate-500">Check size</dt><dd>{i.checkMin || i.checkMax ? `${usd(i.checkMin)}–${usd(i.checkMax)}` : "—"}</dd></div>
                  <div><dt className="text-xs text-slate-500">Deal types</dt><dd>{i.dealTypes.split(",").filter(Boolean).map(dealTypeLabel).join(", ") || "Any"}</dd></div>
                  <div><dt className="text-xs text-slate-500">Accredited</dt><dd>{i.accredited ? "Yes (self-certified)" : "Not confirmed"}</dd></div>
                  <div className="sm:col-span-4"><dt className="text-xs text-slate-500">Markets</dt><dd>{marketSummary(i.preferredStates, i.preferredRegions)}</dd></div>
                  {i.notes && <div className="sm:col-span-4"><dt className="text-xs text-slate-500">Mandate notes</dt><dd className="whitespace-pre-line">{i.notes}</dd></div>}
                </dl>
              </div>
            ) : null,
          )}
        </div>
      ) : (
        <Empty>No investors are waiting for approval.</Empty>
      )}
      </div>

      <Section title={`On Hold: Waiting for the Investor (${onHold.length})`}>
        <p className="mb-4 text-sm text-slate-600">You asked these investors for more information. Their access is paused; when they answer from their login they move back up to the list above, and whoever asked gets a task.</p>
        {onHold.length ? (
          <div className="space-y-3">
            {onHold.map(({ id, investor: i, accessEvents: [ask] }) =>
              i ? (
                <div key={id} className="rounded-lg border border-slate-200 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <Link href={`/admin/investors/${i.id}`} className="font-semibold text-brand-600">{i.name}</Link>
                      <div className="text-sm text-slate-600">{[i.firm, i.email].filter(Boolean).join(" · ")}</div>
                      {ask && <div className="mt-1 text-xs text-slate-500">Asked {date(ask.createdAt)}{ask.by ? ` by ${ask.by}` : ""}</div>}
                    </div>
                    <div className="flex gap-2">{decide(i.id)}</div>
                  </div>
                  {ask?.note && <p className="mt-3 whitespace-pre-line rounded bg-slate-50 p-3 text-sm text-slate-700">{ask.note}</p>}
                </div>
              ) : null,
            )}
          </div>
        ) : <Empty>Nobody is on hold.</Empty>}
      </Section>

      <Section title={`Referral Agent Applications (${agentApps.length})`}>
        <p className="mb-4 text-sm text-slate-600">People who applied through <b>Become a Referral Agent</b> on the website. Approving creates their agent login with the password they chose, assigns their DEAC partner and emails them. Manage approved agents under <Link href="/admin/agents" className="text-brand-600">Referral Agents</Link>.</p>
        {agentApps.length ? (
          <div className="space-y-4">
            {agentApps.map((a) => (
              <div key={a.id} className="rounded-lg border border-slate-200 p-5">
                <div className="text-lg font-semibold">{a.name}</div>
                <div className="text-sm text-slate-600">{[[a.title, a.company].filter(Boolean).join(", "), a.email, formatPhone(a.phone)].filter(Boolean).join(" · ")}</div>
                <div className="mt-1 text-xs text-slate-500">Applied {date(a.createdAt)}{a.source ? ` · heard about us via ${a.source}` : ""}</div>
                <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
                  <div><dt className="text-xs text-slate-500">Based in</dt><dd>{a.location ?? "—"}</dd></div>
                  <div><dt className="text-xs text-slate-500">Would refer</dt><dd>{agentFocusLabel(a.focus) || "—"}</dd></div>
                  {a.experience && <div className="sm:col-span-2"><dt className="text-xs text-slate-500">Background and network</dt><dd className="whitespace-pre-line">{a.experience}</dd></div>}
                </dl>
                {isAdmin ? (
                  <div className="mt-4 flex flex-wrap items-end gap-4">
                    <ActionForm action={approveAgentApplication} submitLabel="Approve agent" success={`${a.name} is approved. Their agent login is ready and they've been emailed.`} className="flex flex-wrap items-end gap-3 [&>button]:mt-0">
                      <input type="hidden" name="id" value={a.id} />
                      <label className="block text-xs text-slate-500">DEAC partner
                        <select name="partnerId" defaultValue={me.id} className="input mt-1 py-1.5"><option value="">No partner yet</option>{partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
                      </label>
                    </ActionForm>
                    <form action={declineAgentApplication}>
                      <input type="hidden" name="id" value={a.id} />
                      <ConfirmButton message={`Decline ${a.name}'s referral agent application? They won't get a login.`} className="btn-danger">Decline</ConfirmButton>
                    </form>
                  </div>
                ) : <p className="mt-4 text-xs text-slate-500">Only Admins can approve referral agents.</p>}
              </div>
            ))}
          </div>
        ) : <Empty>No referral agent applications waiting.</Empty>}
      </Section>
    </div>
  );
}
