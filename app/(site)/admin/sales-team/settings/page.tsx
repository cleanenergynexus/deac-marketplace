import Link from "next/link";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { getAgentSettings } from "@/lib/sales-agents-db";
import { saveSalesTeamSettings } from "@/app/actions/sales-agents";
import { ActionForm } from "@/components/ActionForm";
import { Field, PageHeader, Section } from "@/components/ui";

export const dynamic = "force-dynamic";

function Toggle({ name, label, help, on }: { name: string; label: string; help: string; on: boolean }) {
  return (
    <label className="flex items-start gap-3 rounded-lg border border-slate-200 p-3">
      <input type="checkbox" name={name} defaultChecked={on} className="mt-1" />
      <span><span className="block text-sm font-medium text-slate-900">{label}</span><span className="block text-xs text-slate-500">{help}</span></span>
    </label>
  );
}

export default async function SalesTeamSettings() {
  await requireAdmin();
  const [s, team] = await Promise.all([
    getAgentSettings(),
    db.user.findMany({ where: { role: "ADMIN" }, orderBy: { name: "asc" }, select: { id: true, name: true, gmail: { select: { email: true } } } }),
  ]);
  return (
    <div className="space-y-6">
      <Link href="/admin/sales-team" className="text-sm text-brand-600">← AI Sales Team</Link>
      <PageHeader title="AI Sales Team Settings" subtitle="How much the agents do on their own. Emails are never sent by the app: they are saved as Gmail drafts for a person to send." />
      <Section title="Oversight">
        <ActionForm action={saveSalesTeamSettings} submitLabel="Save settings" success={<>Settings saved. <Link href="/admin/sales-team" className="font-semibold underline">Back to the dashboard</Link></>} className="grid max-w-3xl gap-4">
          <Field label="The agents work for">
            <select name="ownerId" defaultValue={s.ownerId ?? ""} className="input">
              <option value="">First Admin with Gmail linked</option>
              {team.map((u) => <option key={u.id} value={u.id}>{u.name}{u.gmail ? ` (${u.gmail.email})` : " (Gmail not linked)"}</option>)}
            </select>
            <span className="mt-1 block text-xs text-slate-500">On the nightly run, drafts go to this person&apos;s Gmail and follow-up tasks to them. When you click Run, they work for you.</span>
          </Field>
          <Toggle name="nightly" on={s.nightly} label="Review the pipeline every morning" help="The Sales Manager runs after the morning Gmail sync and hands work to the team." />
          <Toggle name="autoDrafts" on={s.autoDrafts} label="Save email drafts in Gmail straight away" help="Off: each email waits on the dashboard until you click Save Draft to Gmail. Either way you send it yourself." />
          <Toggle name="autoTasks" on={s.autoTasks} label="Create follow-up tasks straight away" help="Off: suggested tasks wait for your approval." />
          <Toggle name="webResearch" on={s.webResearch} label="Investor Intelligence researches the web" help="Adds public information about the investor's firm (slower, more Claude usage)." />
          <p className="text-xs text-slate-500">Moving an investor on the Investor CRM board can open listing access, so it always waits for your approval.</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Follow up after (days without contact)"><input name="staleDays" type="number" min={1} max={90} defaultValue={s.staleDays} className="input" /></Field>
            <Field label="Investors worked per run (1-10)"><input name="maxInvestors" type="number" min={1} max={10} defaultValue={s.maxInvestors} className="input" /></Field>
            <Field label="Refresh investor briefs after (days)"><input name="briefDays" type="number" min={1} max={365} defaultValue={s.briefDays} className="input" /></Field>
            <Field label="Don't repeat a decided suggestion for (days)"><input name="cooldownDays" type="number" min={1} max={60} defaultValue={s.cooldownDays} className="input" /></Field>
          </div>
        </ActionForm>
      </Section>
    </div>
  );
}
