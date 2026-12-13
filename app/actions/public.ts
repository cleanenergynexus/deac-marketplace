"use server";
import { startSprint } from "@/lib/sprints-db";
import { codeRegion, locationFromForm, placeShort } from "@/lib/location";
import { redirect } from "next/navigation";
import { phoneFromForm } from "@/lib/phone";
import { db } from "@/lib/db";
import { createInvestorLogin } from "@/lib/login-db";
import { checkPassword, endSession, hashPassword, startSession } from "@/lib/auth";
import { funnelStages } from "@/lib/pipeline";
import { getPipeline } from "@/lib/pipeline-db";
import { claimVisitorEvents, claimVisitorEventsForDeveloper, trackServer } from "@/lib/activity-db";
import { fundingFromForm } from "@/lib/funding";

const s = (f: FormData, k: string) => (f.get(k) as string | null)?.trim() || null;
const n = (f: FormData, k: string) => { const v = s(f, k); return v ? Number(v.replace(/[$,]/g, "")) : null; };
const list = (f: FormData, k: string) => f.getAll(k).map(String).filter(Boolean).join(",");

export async function login(_: unknown, f: FormData) {
  const email = s(f, "email")?.toLowerCase();
  const user = email ? await db.user.findUnique({ where: { email } }) : null;
  if (!user && email && (await db.agentApplication.count({ where: { email, status: "PENDING" } })))
    return { error: "Thanks for applying to be a referral agent. The DEAC team is reviewing your application and will email you once your login is ready." };
  if (!user || !(await checkPassword(String(f.get("password") ?? ""), user.passwordHash))) {
    // Invited people have no usable password until they open their link (agents sent a new link keep their old one).
    if (user?.inviteTokenHash) return { error: "You haven't set a password yet. Open the invite link DEAC sent you, or ask the team for a new one." };
    return { error: "Email or password is incorrect." };
  }
  if (user.role === "AGENT" && user.status !== "APPROVED") return { error: "This referral agent account is suspended. Contact your DEAC partner." };
  await startSession({ uid: user.id, role: user.role as "ADMIN" | "AGENT", status: user.status, name: user.name });
  await claimVisitorEvents(user);
  await trackServer(user, { kind: "LOGIN", path: "/login" });
  const next = s(f, "next");
  if (user.role === "ADMIN") redirect(next?.startsWith("/") ? next : "/admin");
  if (user.role === "AGENT") {
    redirect(next && /^\/(agent|marketplace)(\/|$)/.test(next) ? next : "/agent");
  }
  if (user.status !== "APPROVED") redirect("/pending");
  redirect(next?.startsWith("/") ? next : "/marketplace");
}

export async function logout() {
  await endSession();
  redirect("/");
}

/** Investor membership application. Creates a CRM record (stage APPLIED) and a pending login. */
export async function applyForAccess(_: unknown, f: FormData) {
  const email = s(f, "email")?.toLowerCase();
  const password = String(f.get("password") ?? "");
  if (!email || password.length < 8) return { error: "Email and a password of at least 8 characters are required." };
  if (await db.user.findUnique({ where: { email } })) return { error: "An account with this email already exists. Please sign in." };

  const data = {
    name: s(f, "name") ?? email,
    firm: s(f, "firm"),
    title: s(f, "title"),
    phone: phoneFromForm(f, "phone"),
    investorType: s(f, "investorType"),
    checkMin: n(f, "checkMin"),
    checkMax: n(f, "checkMax"),
    mwMin: n(f, "mwMin"),
    mwMax: n(f, "mwMax"),
    preferredStates: list(f, "states"),
    preferredRegions: list(f, "regions"),
    dealTypes: list(f, "dealTypes"),
    facilityTypes: list(f, "facilityTypes"),
    accredited: f.get("accredited") === "on",
    source: s(f, "source") ?? "Website application",
    notes: s(f, "notes"),
    stage: "APPLIED",
  };
  const investor = await db.investor.upsert({ where: { email }, create: { email, ...data }, update: data });
  const user = await createInvestorLogin("APPLIED", { email, name: data.name, passwordHash: await hashPassword(password), investorId: investor.id }, { by: data.name });
  await db.activity.create({ data: { investorId: investor.id, kind: "SYSTEM", body: "Submitted membership application via website." } });
  if (user.role === "AGENT" && user.status !== "APPROVED") return { error: "This referral agent account is suspended. Contact your DEAC partner." };
  await startSession({ uid: user.id, role: "INVESTOR", status: "PENDING", name: user.name });
  await claimVisitorEvents(user);
  redirect("/pending");
}

/** "Become a Referral Agent" application. Saved for the team to review under Access Requests; approving it creates the agent login. */
export async function applyAsAgent(_: unknown, f: FormData) {
  const email = s(f, "email")?.toLowerCase();
  const name = s(f, "name");
  const password = String(f.get("password") ?? "");
  if (!email || !name || password.length < 10) return { error: "Name, email and a password of at least 10 characters are required." };
  if (await db.user.findUnique({ where: { email } })) return { error: "An account with this email already exists. Please sign in, or use a different email." };
  if (await db.agentApplication.count({ where: { email, status: "PENDING" } })) return { error: "We already have an application from this email. The DEAC team will be in touch soon." };
  await db.agentApplication.create({
    data: {
      email,
      name,
      company: s(f, "company"),
      title: s(f, "title"),
      phone: phoneFromForm(f, "phone"),
      location: s(f, "location"),
      focus: list(f, "focus"),
      experience: s(f, "experience"),
      source: s(f, "source"),
      passwordHash: await hashPassword(password),
    },
  });
  redirect("/referral-agents/thanks");
}

/** Developer project submission → Developer CRM lead + draft listing for the team to score. */
export async function submitProject(_: unknown, f: FormData) {
  const email = s(f, "email")?.toLowerCase();
  const company = s(f, "company");
  const place = locationFromForm(f);
  if (!email || !company || !s(f, "country") || !n(f, "mw")) return { error: "Company, email, country and MW are required." };

  let dev = await db.developer.findFirst({ where: { email } });
  if (!dev) dev = await db.developer.create({ data: { company, contactName: s(f, "contactName") ?? "", email, phone: phoneFromForm(f, "phone"), website: s(f, "website"), experience: s(f, "experience"), source: "Website submission",
    contacts: { create: { name: s(f, "contactName") ?? company, email, phone: phoneFromForm(f, "phone"), source: "Website submission", isPrimary: true } } } });

  const count = await db.project.count();
  const where = placeShort(place);
  const project = await db.project.create({
    data: {
      code: `DEAC-${codeRegion(place)}-${String(count + 1).padStart(3, "0")}`,
      title: s(f, "title") ?? `${n(f, "mw")} MW ${s(f, "facilityType") ?? "Data Center"} – ${where}`,
      developerId: dev.id,
      ...place,
      mw: n(f, "mw")!,
      facilityType: s(f, "facilityType") ?? "Powered Land",
      dealType: s(f, "dealType") ?? "FINANCING",
      fundingNeeded: fundingFromForm(f),
      projectStatus: s(f, "projectStatus") ?? "Site Control",
      summary: s(f, "summary") ?? "",
      powerStatus: s(f, "powerStatus"),
      monthsToPower: n(f, "monthsToPower") ?? undefined,
      powerRateCents: n(f, "powerRateCents"),
      visibility: "DRAFT",
      pipelineStage: funnelStages(await getPipeline(), s(f, "dealType") ?? "FINANCING")[0].value,
    },
  });
  await startSprint(project.id, null);
  await claimVisitorEventsForDeveloper(dev.id);
  await db.activity.create({ data: { developerId: dev.id, kind: "SYSTEM", body: `Submitted project "${s(f, "title") ?? where}" via website.` } });
  redirect("/developers/thanks");
}

/** First-run admin creation; refuses once any admin exists or if the token is wrong. */
export async function createFirstAdmin(_: unknown, f: FormData) {
  const token = process.env.SETUP_TOKEN;
  if (!token || String(f.get("token")) !== token) return { error: "Setup token is incorrect." };
  if ((await db.user.count({ where: { role: "ADMIN" } })) > 0) return { error: "An admin already exists. Please sign in." };
  const email = s(f, "email")?.toLowerCase();
  const password = String(f.get("password") ?? "");
  if (!email || password.length < 10) return { error: "Email and a password of at least 10 characters are required." };
  const user = await db.user.create({ data: { email, name: s(f, "name") ?? email, passwordHash: await hashPassword(password), role: "ADMIN", status: "APPROVED" } });
  if (user.role === "AGENT" && user.status !== "APPROVED") return { error: "This referral agent account is suspended. Contact your DEAC partner." };
  await startSession({ uid: user.id, role: "ADMIN", status: "APPROVED", name: user.name });
  redirect("/admin");
}
