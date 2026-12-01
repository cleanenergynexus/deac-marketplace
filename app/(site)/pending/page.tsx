import Link from "next/link";
import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { parseLogin } from "@/lib/login";
import { assertNever } from "@/lib/tasks";
import { openInfoRequest } from "@/lib/login-db";
import { resubmitInvestorInfo } from "@/app/actions/login";
import { ActionForm } from "@/components/ActionForm";
import { PhoneInput } from "@/components/PhoneInput";
import { Field } from "@/components/ui";
import { date } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function Pending() {
  const u = await currentUser();
  if (!u) redirect("/login");
  if (u.role === "AGENT") redirect("/agent");
  if (u.role !== "INVESTOR") redirect("/");
  const login = parseLogin(u.status);
  switch (login) {
    case "APPROVED":
      redirect("/marketplace");
    case "PENDING":
      return (
        <Card title="Application Received">
          Thanks, {u.name.split(" ")[0]}. The DEAC team reviews every investor personally. You&apos;ll get an email once your membership is approved, and the full portfolio will unlock here.
        </Card>
      );
    case "REJECTED":
      return (
        <Card title="Application Not Approved">
          Thank you for your interest. Your application doesn&apos;t match our current network criteria. We&apos;ll keep your profile on file.
        </Card>
      );
    case "INFO_REQUESTED":
      return <InfoRequested userId={u.id} name={u.name} investor={u.investor} />;
    default:
      return assertNever(login);
  }
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-lg card p-8 text-center">
      <h1 className="text-xl font-bold">{title}</h1>
      <p className="mt-3 text-slate-600">{children}</p>
      <Link href="/" className="btn-ghost mt-6">Back to home</Link>
    </div>
  );
}

type InvestorBits = { name: string; firm: string | null; title: string | null; phone: string | null; linkedin: string | null; city: string | null; country: string | null } | null;

async function InfoRequested({ userId, name, investor: i }: { userId: string; name: string; investor: InvestorBits }) {
  const ask = await openInfoRequest(userId);
  return (
    <div className="mx-auto max-w-2xl">
      <h1 className="text-2xl font-bold">A Few More Details, Please</h1>
      <p className="mt-1 text-sm text-slate-600">Before we open confidential project details, the DEAC team needs a little more information. Your access is paused until we&apos;ve reviewed it.</p>
      {ask?.note && (
        <div className="mt-5 rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-950">
          <div className="text-xs font-semibold uppercase tracking-wide text-blue-800">{ask.by ? `${ask.by} asked` : "The DEAC team asked"} on {date(ask.createdAt)}</div>
          <p className="mt-2 whitespace-pre-line">{ask.note}</p>
        </div>
      )}
      <ActionForm action={resubmitInvestorInfo} submitLabel="Send to the DEAC team" className="card mt-6 space-y-4 p-6">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Full name"><input name="name" required defaultValue={i?.name ?? name} className="input" /></Field>
          <Field label="Firm"><input name="firm" defaultValue={i?.firm ?? ""} className="input" /></Field>
          <Field label="Title"><input name="title" defaultValue={i?.title ?? ""} className="input" /></Field>
          <Field label="Phone"><PhoneInput name="phone" defaultValue={i?.phone} defaultCountry={i?.country} /></Field>
          <Field label="LinkedIn profile"><input name="linkedin" defaultValue={i?.linkedin ?? ""} placeholder="https://www.linkedin.com/in/…" className="input" /></Field>
          <Field label="City"><input name="city" defaultValue={i?.city ?? ""} className="input" /></Field>
        </div>
        <Field label="Your answer"><textarea name="reply" required rows={6} className="input" placeholder="Answer the team's questions here: who you are, the firm or fund you represent, its website…" /></Field>
      </ActionForm>
    </div>
  );
}
