"use server";
// Request more information from an investor (puts their login on hold) and the investor's answer (back to review).
// State machine: lib/login.ts.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { currentUser, requireAdmin } from "@/lib/auth";
import { sendEmail } from "@/lib/email";
import { appUrl } from "@/lib/email-templates-db";
import { recordSentEmail } from "@/lib/gmail-db";
import { moveInvestorLogin, openInfoRequest } from "@/lib/login-db";
import { phoneFromForm } from "@/lib/phone";

type State = { error?: string; ok?: boolean } | undefined;
const s = (f: FormData, k: string) => (f.get(k) as string | null)?.trim() || null;

/**
 * Team: asks an investor for more information. Their login goes on hold (Info requested) until they answer on /pending,
 * and with `projectId` (from an NDA row) that listing's NDA goes back to waiting for review.
 */
export async function requestInvestorInfo(_: State, f: FormData): Promise<State> {
  const admin = await requireAdmin();
  const message = s(f, "message");
  const projectId = s(f, "projectId");
  if (!message) return { error: "Write what you need from them." };
  const inv = await db.investor.findUnique({ where: { id: String(f.get("investorId")) }, include: { user: true } });
  if (!inv) return { error: "That investor no longer exists." };
  if (!inv.user || inv.user.role !== "INVESTOR") return { error: `${inv.name} has no marketplace login, so there's nothing to put on hold. Email them from their record instead.` };
  const project = projectId ? await db.project.findUnique({ where: { id: projectId }, select: { id: true, code: true, title: true } }) : null;

  const moved = await moveInvestorLogin(inv.user.id, "INFO_REQUESTED", { note: message, projectId: project?.id ?? null, by: admin.name, byId: admin.id });
  if (!moved.ok) return { error: moved.error };
  // Their login is on hold now, so nothing on the marketplace is open to them. The NDA waits for the team to look again
  // once they've answered (if this step fails, the hold still blocks access and Confirm/Decline stay available).
  if (project) await db.dealStep.updateMany({ where: { projectId: project.id, investorId: inv.id, step: "NDA" }, data: { status: "PENDING", reviewedAt: null } });
  await db.investor.update({ where: { id: inv.id }, data: { stage: "VETTING" } });
  await db.activity.create({ data: { investorId: inv.id, projectId: project?.id ?? null, kind: "STAGE", by: admin.name, body: `Marketplace access on hold: more information requested by ${admin.name}${project ? ` (NDA for ${project.code} back to waiting)` : ""}. Stage → VETTING` } });

  const first = inv.name.split(" ")[0];
  const subject = "DEAC Marketplace: a few more details needed";
  const text = `Hi ${first},\n\nThank you for your interest${project ? ` in ${project.title}` : " in the DEAC Marketplace"}. Before we can open confidential project details, we need a little more information.\n\n${message}\n\nSign in at ${appUrl()}/login and you'll find a short form to send it to us. Your access is paused until we've reviewed it.\n\n— ${admin.name}, DEAC`;
  const mail = await sendEmail({ to: inv.email, toName: inv.name, subject, text, fromUserId: admin.id, investorId: inv.id });
  if (mail.status === "SENT") await recordSentEmail({ investorId: inv.id }, { subject, text, by: admin.name, projectId: project?.id, gmail: mail.gmail });

  revalidatePath("/admin", "layout");
  revalidatePath(`/admin/investors/${inv.id}`);
  if (project) revalidatePath(`/admin/projects/${project.id}`);
  return { ok: true };
}

/** Investor on hold: updates their details, answers the team, and goes back into the Access Requests queue. */
export async function resubmitInvestorInfo(_: State, f: FormData): Promise<State> {
  const u = await currentUser();
  if (!u || u.role !== "INVESTOR" || !u.investorId) redirect("/login");
  const reply = s(f, "reply");
  const name = s(f, "name");
  if (!reply || !name) return { error: "Your name and an answer to the team's request are required." };
  const ask = await openInfoRequest(u.id);

  const moved = await moveInvestorLogin(u.id, "RESUBMITTED", { note: reply, projectId: ask?.projectId ?? null, by: name });
  if (!moved.ok) redirect("/pending"); // already answered (double submit or another tab) or already decided
  await db.investor.update({
    where: { id: u.investorId },
    data: { name, firm: s(f, "firm"), title: s(f, "title"), phone: phoneFromForm(f, "phone"), linkedin: s(f, "linkedin"), city: s(f, "city"), stage: "APPLIED" },
  });
  await db.user.update({ where: { id: u.id }, data: { name } });
  await db.activity.create({ data: { investorId: u.investorId, projectId: ask?.projectId ?? null, kind: "STAGE", by: name, body: `Sent the information the team asked for:\n\n${reply}\n\nStage → APPLIED (back in Access Requests).` } });

  // Tell whoever asked; if nobody is on record, every Admin-level team member.
  const subject = `${name} sent the information you asked for`;
  const body = `${name} answered your request for more information:\n\n${reply}\n\nReview and approve or decline under Access Requests.`;
  const asker = ask?.byId ? await db.user.findFirst({ where: { id: ask.byId, role: "ADMIN" }, select: { id: true, email: true } }) : null;
  await db.activity.create({ data: { kind: "TASK", subject: `Review ${name}'s access request`, body: `${body}\n\nOpen: /admin/access`, investorId: u.investorId, projectId: ask?.projectId ?? null, assigneeId: asker?.id ?? null, by: "Access Requests", dueAt: new Date() } });
  const to = asker ? [asker.email] : (await db.user.findMany({ where: { role: "ADMIN", staffLevel: "ADMIN" }, select: { email: true } })).map((x) => x.email);
  for (const email of to) await sendEmail({ to: email, subject, text: `${body}\n\n${appUrl()}/admin/access\n\n— DEAC Marketplace` });

  revalidatePath("/admin", "layout");
  redirect("/pending");
}
