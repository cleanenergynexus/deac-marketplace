"use server";
import { codeRegion } from "@/lib/location";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { moveInvestorLogin } from "@/lib/login-db";
import { checkPassword, hashPassword, requireAdmin, requireTeamAdmin } from "@/lib/auth";
import { checkStaffChange } from "@/lib/tasks";
import { getTeam } from "@/lib/tasks-db";
import { evaluate, parseInputs, type ValuationInputs } from "@/lib/valuation";
import { normalizeScoring, type ScoringConfig } from "@/lib/scoring";
import { getScoring } from "@/lib/scoring-db";
import { sendEmail } from "@/lib/email";
import { emailSettings, welcomeEmail } from "@/lib/email-templates-db";
import { campaignHtml } from "@/lib/email-templates";
import { marketMatches, marketsOverlap } from "@/lib/regions";
import { parseDocRows, planDocChanges } from "@/lib/documents";
import { fileUrl } from "@/lib/dataroom";
import { deleteStored } from "@/lib/storage";
import { isStage, SECTIONS, STAGE_INFO, stageRank, type Stage } from "@/lib/disclosure";
import { allStages, funnelStages, normalizePipeline, pipelineLabel, placeStage, projectStage, type PipelineConfig } from "@/lib/pipeline";
import { getPipeline } from "@/lib/pipeline-db";
import { normalizePhone, phoneFromForm } from "@/lib/phone";
import { addressFromForm } from "@/lib/address";
import { firmIdFor, touchInterest } from "@/lib/investor-crm-db";
import { importedValuation, projectData } from "@/lib/project-form";
import { referrerFromForm } from "@/lib/agents-db";
import { dataRoomProjectId, syncLinkedListings } from "@/lib/listing-links-db";
import { dealShort, groupRootId } from "@/lib/listing-links";
import { DEAL_TYPES } from "@/lib/constants";
import { startSprint } from "@/lib/sprints-db";

const csvList = (v: string) => v.split(",").map((x) => x.trim()).filter(Boolean);

const s = (f: FormData, k: string) => (f.get(k) as string | null)?.trim() || null;
const n = (f: FormData, k: string) => { const v = s(f, k); return v ? Number(v.replace(/[$,%]/g, "")) : null; };
const list = (f: FormData, k: string) => f.getAll(k).map(String).filter(Boolean).join(",");

// ---------- Investors ----------
function investorData(f: FormData) {
  const address = addressFromForm(f);
  // A number typed without a country code belongs to the contact's country.
  const home = address.country ?? "US";
  return {
    ...address,
    name: s(f, "name") ?? "",
    firm: s(f, "firm")?.replace(/\s+/g, " ") ?? null,
    title: s(f, "title"),
    phone: phoneFromForm(f, "phone", home),
    mobile: phoneFromForm(f, "mobile", home),
    linkedin: s(f, "linkedin"),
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
    ndaSigned: f.get("ndaSigned") === "on",
    source: s(f, "source"),
    tags: s(f, "tags") ?? "",
    owner: s(f, "owner"),
    notes: s(f, "notes"),
  };
}

/** The Investor CRM company for the typed firm name (found or created), with the name kept on the contact too. */
async function withFirm(data: ReturnType<typeof investorData>) {
  const firmId = await firmIdFor(data.firm, data.investorType);
  const firm = firmId ? (await db.investorFirm.findUnique({ where: { id: firmId }, select: { name: true } }))?.name ?? data.firm : null;
  return { ...data, firm, firmId };
}

export async function createInvestor(f: FormData) {
  const admin = await requireAdmin();
  const email = s(f, "email")!.toLowerCase();
  if (await db.investor.count({ where: { email } })) throw new Error("An investor with that email is already in the CRM.");
  const data = await withFirm(investorData(f));
  const inv = await db.investor.create({ data: { email, stage: s(f, "stage") ?? "PROSPECT", ...data, owner: data.owner ?? admin.name, referredById: await referrerFromForm(f) } });
  // Added from a listing's board: link them to it straight away.
  const projectId = s(f, "projectId");
  if (projectId) await touchInterest(inv.id, projectId, "ADDED", admin.name);
  revalidatePath("/admin/investors", "layout");
  redirect(`/admin/investors/${inv.id}`);
}

export async function updateInvestor(f: FormData) {
  const admin = await requireAdmin();
  const id = String(f.get("id"));
  const inv = await db.investor.findUnique({ where: { id }, select: { email: true } });
  if (!inv) return;
  // Email can be corrected (e.g. a typo from a referral agent). Their marketplace login moves with it.
  const email = s(f, "email")?.toLowerCase() ?? inv.email;
  const changed = email !== inv.email;
  if (changed) {
    const back = (error: string) => redirect(`/admin/investors/${id}?tab=profile&emailError=${error}`);
    if (!isEmail(email)) back("invalid");
    if (await db.investor.count({ where: { email, id: { not: id } } })) back("crm");
    if (await db.user.count({ where: { email, OR: [{ investorId: null }, { investorId: { not: id } }] } })) back("login");
  }
  await db.$transaction([
    db.investor.update({ where: { id }, data: { ...(await withFirm(investorData(f))), email, referredById: await referrerFromForm(f) } }),
    ...(changed ? [
      db.user.updateMany({ where: { investorId: id }, data: { email } }),
      db.activity.create({ data: { investorId: id, kind: "SYSTEM", by: admin.name, body: `Email changed from ${inv.email} to ${email} by ${admin.name}.` } }),
    ] : []),
  ]);
  revalidatePath("/admin/investors", "layout");
}

const isEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

export async function setInvestorStage(f: FormData) {
  const admin = await requireAdmin();
  const id = String(f.get("id"));
  const stage = String(f.get("stage"));
  const inv = await db.investor.update({ where: { id }, data: { stage }, include: { user: true } });
  await db.activity.create({ data: { investorId: id, kind: "STAGE", body: `Stage → ${stage}`, by: admin.name } });
  // Approving the CRM record also approves their login (and declining revokes it). Other stages leave the login alone.
  const meta = { by: admin.name, byId: admin.id };
  if (inv.user && (stage === "APPROVED" || stage === "ACTIVE") && inv.user.status !== "APPROVED") {
    if ((await moveInvestorLogin(inv.user.id, "APPROVED", meta)).ok)
      await sendEmail({ to: inv.email, toName: inv.name, fromUserId: admin.id, investorId: inv.id, ...(await welcomeEmail("INVESTOR_APPROVED", { firstName: inv.name.split(" ")[0], email: inv.email, sender: admin.name })) });
  }
  if (inv.user && stage === "DECLINED" && inv.user.status !== "REJECTED") await moveInvestorLogin(inv.user.id, "DECLINED", meta);
  revalidatePath(`/admin/investors/${id}`);
  revalidatePath("/admin", "layout");
}

export async function logActivity(f: FormData) {
  const admin = await requireAdmin();
  const investorId = s(f, "investorId");
  const developerId = s(f, "developerId");
  const body = s(f, "body");
  if (!body) return;
  await db.activity.create({ data: { investorId, developerId, kind: s(f, "kind") ?? "NOTE", body, by: admin.name } });
  if (investorId) {
    await db.investor.update({ where: { id: investorId }, data: { lastContactAt: new Date() } });
    revalidatePath(`/admin/investors/${investorId}`);
  }
  if (developerId) revalidatePath(`/admin/developers/${developerId}`);
}

/** CSV import: header row with any of name,email,firm,title,phone,investorType,states,source,tags */
export async function importInvestors(f: FormData) {
  await requireAdmin();
  const file = f.get("file") as File | null;
  const text = file && file.size ? await file.text() : String(f.get("csv") ?? "");
  const rows = parseCsv(text);
  if (rows.length < 2) return;
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (r: string[], k: string) => { const i = header.indexOf(k.toLowerCase()); return i >= 0 ? r[i]?.trim() || null : null; };
  let created = 0;
  for (const r of rows.slice(1)) {
    const email = col(r, "email")?.toLowerCase();
    if (!email) continue;
    const exists = await db.investor.findUnique({ where: { email } });
    if (exists) continue;
    const firm = col(r, "firm");
    await db.investor.create({ data: { email, name: col(r, "name") ?? email, firm, firmId: await firmIdFor(firm, col(r, "investorType")), title: col(r, "title"), phone: normalizePhone(col(r, "phone")), investorType: col(r, "investorType"), preferredStates: (col(r, "states") ?? "").replace(/[;| ]+/g, ","), source: col(r, "source") ?? "CSV import", tags: col(r, "tags") ?? "" } });
    created++;
  }
  revalidatePath("/admin/investors", "layout");
  redirect(`/admin/investors/contacts?imported=${created}`);
}

function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cur); out.push(row); row = []; cur = ""; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); out.push(row); }
  return out.filter((r) => r.some((x) => x.trim()));
}

// ---------- Developers ----------
function developerData(f: FormData) {
  return { company: s(f, "company") ?? "", ...addressFromForm(f), website: s(f, "website"), hq: s(f, "hq"), experience: s(f, "experience"), mwDelivered: n(f, "mwDelivered"), source: s(f, "source"), owner: s(f, "owner"), notes: s(f, "notes") };
}
/** New company plus its first (primary) contact. After this, contact details are edited on the contact record. */
export async function createDeveloper(f: FormData) {
  const admin = await requireAdmin();
  const contact = { name: s(f, "contactName") ?? "", email: (s(f, "email") ?? "").toLowerCase(), phone: phoneFromForm(f, "phone", s(f, "country") ?? "US"), title: s(f, "contactTitle") };
  const d = await db.developer.create({ data: { ...developerData(f), referredById: await referrerFromForm(f), contactName: contact.name, email: contact.email, phone: contact.phone, stage: placeStage(allStages(await getPipeline()), s(f, "stage")),
    contacts: { create: { ...contact, email: contact.email || null, isPrimary: true, source: s(f, "source"), owner: s(f, "owner") ?? admin.name } } } });
  redirect(`/admin/developers/${d.id}`);
}
export async function updateDeveloper(f: FormData) {
  await requireAdmin();
  const id = String(f.get("id"));
  await db.developer.update({ where: { id }, data: { ...developerData(f), referredById: await referrerFromForm(f) } });
  revalidatePath(`/admin/developers/${id}`);
}
export async function setDeveloperStage(f: FormData) {
  const admin = await requireAdmin();
  const id = String(f.get("id"));
  const stage = String(f.get("stage"));
  const stages = allStages(await getPipeline());
  if (!stages.some((s) => s.value === stage)) throw new Error("Unknown stage.");
  await db.developer.update({ where: { id }, data: { stage } });
  await db.activity.create({ data: { developerId: id, kind: "STAGE", body: `Stage → ${pipelineLabel(stages, stage)}`, by: admin.name } });
  revalidatePath(`/admin/developers/${id}`);
  revalidatePath("/admin/developers");
}
/** Moves one project on the Developer CRM board. Each project advances on its own, so one can close while another is passed. */
export async function setProjectPipelineStage(f: FormData) {
  const admin = await requireAdmin();
  const id = String(f.get("id"));
  const stage = String(f.get("stage"));
  const current = await db.project.findUniqueOrThrow({ where: { id }, select: { dealType: true } });
  const stages = funnelStages(await getPipeline(), current.dealType);
  if (!stages.some((s) => s.value === stage)) throw new Error("That stage isn't in this deal type's funnel.");
  const p = await db.project.update({ where: { id }, data: { pipelineStage: stage } });
  const contactId = p.contactId ?? (await db.contact.findFirst({ where: { developerId: p.developerId, isPrimary: true }, select: { id: true } }))?.id ?? null;
  await db.activity.create({ data: { developerId: p.developerId, contactId, projectId: p.id, kind: "STAGE", body: `${p.code} (${p.title}) stage → ${pipelineLabel(stages, stage)}`, by: admin.name } });
  await startSprint(p.id, admin);
  revalidatePath("/admin", "layout");
}
export async function addTeamMember(f: FormData) {
  await requireAdmin();
  const developerId = String(f.get("developerId"));
  await db.teamMember.create({ data: { developerId, name: s(f, "name") ?? "", title: s(f, "title") ?? "", bio: s(f, "bio") ?? "", photoUrl: s(f, "photoUrl") } });
  revalidatePath(`/admin/developers/${developerId}`);
}
export async function deleteTeamMember(f: FormData) {
  await requireAdmin();
  const m = await db.teamMember.delete({ where: { id: String(f.get("id")) } });
  revalidatePath(`/admin/developers/${m.developerId}`);
}

// ---------- Projects / listings ----------
/** New projects start in the first column of their deal type's funnel unless the form picked another stage of that funnel. */
async function pipelineStageFrom(f: FormData, dealType: string) {
  const stages = funnelStages(await getPipeline(), dealType);
  return placeStage(stages, s(f, "pipelineStage"));
}
export async function createProject(f: FormData) {
  const admin = await requireAdmin();
  const data = projectData(f);
  const count = await db.project.count();
  const p = await db.project.create({ data: { ...data, monthsToPower: data.monthsToPower ?? undefined, pipelineStage: await pipelineStageFrom(f, data.dealType), code: s(f, "code") ?? `DEAC-${codeRegion(data)}-${String(count + 1).padStart(3, "0")}` } });
  await startSprint(p.id, admin);
  redirect(`/admin/projects/${p.id}`);
}
/** Last step of the import wizard: saves the reviewed listing, creating the developer if it's new. */
export async function createImportedProject(f: FormData) {
  const admin = await requireAdmin();
  let developerId = String(f.get("developerId") ?? "");
  if (developerId === "__new__") {
    const company = s(f, "devCompany");
    if (!company) throw new Error("Enter the developer's company name.");
    const dev = await db.developer.create({
      data: { company, contactName: s(f, "devContactName") ?? company, email: s(f, "devEmail") ?? "", phone: phoneFromForm(f, "devPhone"), website: s(f, "devWebsite"), source: "Document import", stage: "LEAD", owner: admin.name,
        contacts: s(f, "devContactName") ? { create: { name: s(f, "devContactName")!, email: s(f, "devEmail")?.toLowerCase(), phone: phoneFromForm(f, "devPhone"), source: "Document import", owner: admin.name, isPrimary: true } } : undefined },
    });
    developerId = dev.id;
  }
  f.set("developerId", developerId);
  const data = projectData(f);
  if (!data.country || !data.facilityType || !data.dealType || !data.projectStatus) throw new Error("Country, facility type, deal type and project status are required.");

  const valuationInputs = importedValuation(f, data);

  const count = await db.project.count();
  const p = await db.project.create({ data: { ...data, developerId, valuationInputs, pipelineStage: await pipelineStageFrom(f, data.dealType), monthsToPower: data.monthsToPower ?? undefined, code: `DEAC-${codeRegion(data)}-${String(count + 1).padStart(3, "0")}` } });
  const source = s(f, "sourceName");
  const contacts = s(f, "contactsNote");
  await startSprint(p.id, admin);
  await db.activity.create({ data: { developerId, kind: "SYSTEM", by: admin.name, body: `${p.code} imported from ${source ?? "a document"}.${contacts ? ` Contacts in the document: ${contacts}` : ""}` } });
  revalidatePath("/admin/projects");
  redirect(`/admin/projects/${p.id}`);
}
export async function updateProject(f: FormData) {
  await requireAdmin();
  const id = String(f.get("id"));
  const data = projectData(f);
  const before = await db.project.findUniqueOrThrow({ where: { id }, select: { dealType: true, pipelineStage: true, developer: { select: { stage: true } } } });
  // A new deal type means a different funnel: keep the column if that funnel has it, otherwise start at its first column.
  const pipelineStage = before.dealType === data.dealType ? undefined : projectStage(await getPipeline(), { dealType: data.dealType, pipelineStage: before.pipelineStage }, before.developer.stage);
  await db.project.update({ where: { id }, data: { ...data, pipelineStage, monthsToPower: data.monthsToPower ?? undefined } });
  // Linked listings (same project for Sale / Lease / Financing) get the project facts too.
  const synced = await syncLinkedListings(id, { ...data, monthsToPower: data.monthsToPower ?? undefined });
  // The editor sends the whole document list; make the project's documents match it.
  const rows = parseDocRows(f.get("documents"));
  if (rows) {
    const plan = planDocChanges(await db.document.findMany({ where: { projectId: id } }), rows);
    // Data room picks must be files of this project's data room (shared by linked listings); their link points at the access-checked download route.
    const room = await dataRoomProjectId(id);
    const ownFiles = new Set((await db.dataRoomFile.findMany({ where: { projectId: room, id: { in: plan.create.flatMap((r) => r.fileId ?? []) } }, select: { id: true } })).map((f) => f.id));
    const creates = plan.create.filter((r) => !r.fileId || ownFiles.has(r.fileId));
    await db.$transaction([
      db.document.deleteMany({ where: { projectId: id, id: { in: plan.remove } } }),
      ...plan.update.map((r) => db.document.updateMany({ where: { id: r.id, projectId: id }, data: { name: r.name, url: r.url, access: r.access } })),
      ...creates.map((r) => db.document.create({ data: { projectId: id, name: r.name, url: r.fileId ? fileUrl(r.fileId) : r.url, access: r.access, category: "Other", fileId: r.fileId ?? null } })),
    ]);
  }
  for (const x of [id, ...synced]) {
    revalidatePath(`/admin/projects/${x}`);
    revalidatePath(`/marketplace/${x}`);
  }
  revalidatePath("/marketplace");
}

/**
 * Duplicates a listing as a linked listing with another deal type (e.g. the Sale listing re-marketed for Lease).
 * The copy shares the original's data room, screening and valuation, and project facts stay in sync; pricing,
 * terms, deal stage, visibility, documents shown to investors and investor access are its own from here on.
 */
export async function duplicateListing(f: FormData) {
  const admin = await requireAdmin();
  const id = String(f.get("id"));
  const dealType = String(f.get("dealType") ?? "");
  if (!DEAL_TYPES.some((t) => t.value === dealType)) throw new Error("Pick a deal type for the new listing.");
  const src = await db.project.findUniqueOrThrow({ where: { id }, include: { documents: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } } });
  const root = groupRootId(src);
  const {
    id: _id, code: _code, createdAt: _c, updatedAt: _u, linkedToId: _l, documents,
    ...copy
  } = src;
  const count = await db.project.count();
  const p = await db.project.create({
    data: {
      ...copy,
      title: s(f, "title") ?? src.title,
      dealType,
      fundingNeeded: n(f, "fundingNeeded") ?? src.fundingNeeded,
      term: dealType === src.dealType ? src.term : null,
      dealStage: "MARKETING",
      visibility: "DRAFT",
      pipelineStage: placeStage(funnelStages(await getPipeline(), dealType), null),
      code: `DEAC-${codeRegion(src)}-${String(count + 1).padStart(3, "0")}`,
      linkedToId: root,
      // Start from the same documents; from here on each listing chooses what its investors see.
      documents: { create: documents.map((d) => ({ name: d.name, category: d.category, url: d.url, access: d.access, fileId: d.fileId })) },
    },
  });
  await startSprint(p.id, admin);
  await db.activity.create({ data: { developerId: src.developerId, projectId: p.id, kind: "SYSTEM", by: admin.name, body: `${p.code} (${dealShort(dealType)}) duplicated from ${src.code} (${dealShort(src.dealType)}). Project facts and the data room stay in sync between them.` } });
  revalidatePath("/admin/projects");
  revalidatePath(`/admin/projects/${id}`);
  redirect(`/admin/projects/${p.id}?duplicated=1`);
}
/** Deletes a listing and everything attached to it. */
export async function deleteProject(f: FormData) {
  const admin = await requireAdmin();
  const id = String(f.get("id"));
  const p = await db.project.findUnique({ where: { id }, include: { linked: { select: { id: true }, orderBy: { createdAt: "asc" } } } });
  if (!p) redirect("/admin/projects");
  // Deleting an original that has linked listings: the oldest linked listing takes over the shared data room
  // and screening, and becomes the group's original. Wizard drafts belong to their own listing and go with it
  // (files they saved stay in the data room).
  if (p.linked.length) {
    const [heir, ...rest] = p.linked.map((x) => x.id);
    await db.$transaction([
      db.project.update({ where: { id: heir }, data: { linkedToId: null } }),
      db.project.updateMany({ where: { id: { in: rest } }, data: { linkedToId: heir } }),
      db.dataRoomFolder.updateMany({ where: { projectId: id }, data: { projectId: heir } }),
      db.dataRoomFile.updateMany({ where: { projectId: id }, data: { projectId: heir } }),
      db.screening.deleteMany({ where: { projectId: heir } }),
      db.screening.updateMany({ where: { projectId: id }, data: { projectId: heir } }),
    ]);
  }
  const stored = await db.dataRoomFile.findMany({ where: { projectId: id }, select: { storageKey: true } });
  await db.$transaction([
    db.loi.deleteMany({ where: { projectId: id } }),
    db.analysisRequest.deleteMany({ where: { projectId: id } }),
    db.project.delete({ where: { id } }), // documents, data room and NDA/diligence steps cascade
  ]);
  await deleteStored(stored.map((f) => f.storageKey));
  await db.activity.create({ data: { developerId: p.developerId, kind: "SYSTEM", by: admin.name, body: `Listing ${p.code} (${p.title}) deleted.` } });
  revalidatePath("/admin/projects");
  revalidatePath("/marketplace");
  redirect("/admin/projects");
}


/** Which listing sections each stage unlocks, plus the project NDA link. */
export async function saveDisclosure(f: FormData) {
  await requireAdmin();
  const id = String(f.get("projectId"));
  const map = Object.fromEntries(SECTIONS.map((x) => [x.key, isStage(f.get(x.key)) ? String(f.get(x.key)) : x.default]));
  await db.project.update({ where: { id }, data: { disclosure: JSON.stringify(map), ndaUrl: s(f, "ndaUrl") } });
  revalidatePath(`/admin/projects/${id}`);
  revalidatePath(`/marketplace/${id}`);
}

/** Admin sets an investor's stage on a listing directly (e.g. NDA signed offline). Lowering it revokes later steps. */
export async function grantStage(f: FormData) {
  const admin = await requireAdmin();
  const projectId = String(f.get("projectId"));
  const investorId = String(f.get("investorId"));
  const target = String(f.get("stage"));
  if (!isStage(target) || !investorId) return;
  const now = new Date();
  const want = (step: Stage) => (stageRank(step) <= stageRank(target) ? "APPROVED" : null);
  for (const step of ["NDA", "DILIGENCE"] as const) {
    const where = { projectId_investorId_step: { projectId, investorId, step } };
    const status = want(step);
    if (status) await db.dealStep.upsert({ where, create: { projectId, investorId, step, status, reviewedAt: now, signerName: `Confirmed by ${admin.name}` }, update: { status, reviewedAt: now } });
    else await db.dealStep.updateMany({ where: { projectId, investorId, step, status: "APPROVED" }, data: { status: "DECLINED", reviewedAt: now } });
  }
  if (want("LOI")) await db.loi.upsert({ where: { projectId_investorId: { projectId, investorId } }, create: { projectId, investorId, status: "APPROVED", reviewedAt: now }, update: { status: "APPROVED", reviewedAt: now } });
  else await db.loi.updateMany({ where: { projectId, investorId, status: "APPROVED" }, data: { status: "DECLINED", reviewedAt: now } });
  const p = await db.project.findUnique({ where: { id: projectId } });
  await db.activity.create({ data: { investorId, projectId, kind: "SYSTEM", by: admin.name, body: `Access to ${p?.code} set to ${STAGE_INFO[target].label}.` } });
  await touchInterest(investorId, projectId, target === "DILIGENCE" ? "DILIGENCE" : target === "LOI" ? "LOI_APPROVED" : target === "NDA" ? "NDA" : "ADDED", admin.name);
  revalidatePath("/admin/investors", "layout");
  revalidatePath(`/admin/projects/${projectId}`);
  revalidatePath(`/marketplace/${projectId}`);
  revalidatePath("/admin/lois");
}

/** Saves calculator inputs + score to a project (lead scoring). */
export async function saveValuation(projectId: string, inputs: ValuationInputs) {
  await requireAdmin();
  const r = evaluate(inputs, await getScoring());
  const scored = { valuationInputs: JSON.stringify(inputs), valueScore: r.score, adjustedValueMw: r.adjustedValueMw };
  const p = await db.project.update({ where: { id: projectId }, data: scored });
  for (const x of await syncLinkedListings(projectId, scored)) revalidatePath(`/admin/projects/${x}`);
  const dev = await db.developer.findUnique({ where: { id: p.developerId } });
  if (dev && ["LEAD", "SCREENING"].includes(dev.stage) && allStages(await getPipeline()).some((s) => s.value === "SCORED")) await db.developer.update({ where: { id: dev.id }, data: { stage: "SCORED" } });
  await db.activity.create({ data: { developerId: p.developerId, kind: "SYSTEM", body: `${p.code} scored ${r.score} (${r.recommendation.label}); market value $${Math.round(r.adjustedValueMw).toLocaleString()}/MW.` } });
  revalidatePath(`/admin/projects/${projectId}`);
  revalidatePath("/admin/projects");
  return { score: r.score };
}
export async function getSavedInputs(projectId: string) {
  await requireAdmin();
  const p = await db.project.findUnique({ where: { id: projectId } });
  return parseInputs(p?.valuationInputs);
}

// ---------- LOIs & intake ----------
export async function reviewLoi(f: FormData) {
  const admin = await requireAdmin();
  const id = String(f.get("id"));
  const status = String(f.get("status")); // APPROVED | DECLINED
  const loi = await db.loi.update({ where: { id }, data: { status, reviewedAt: new Date() }, include: { project: true, investor: true } });
  await db.activity.create({ data: { investorId: loi.investorId, projectId: loi.projectId, kind: "SYSTEM", body: `LOI for ${loi.project.code} ${status.toLowerCase()}${status === "APPROVED" ? " — LOI stage unlocked" : ""}.`, by: admin.name } });
  if (status === "APPROVED") await touchInterest(loi.investorId, loi.projectId, "LOI_APPROVED", admin.name);
  revalidatePath("/admin/investors", "layout");
  if (status === "APPROVED") {
    if (loi.investor.stage === "APPROVED") await db.investor.update({ where: { id: loi.investorId }, data: { stage: "ACTIVE" } });
    await sendEmail({ to: loi.investor.email, toName: loi.investor.name, fromUserId: admin.id, investorId: loi.investorId, subject: `Data room access: ${loi.project.code}`, text: `Hi ${loi.investor.name},\n\nYour letter of interest for ${loi.project.title} (${loi.project.code}) has been accepted. The LOI-level details and documents are now open in your DEAC Marketplace portal. When you're ready to go deeper, confirm your interest on the listing to request the full data room.\n\n— DEAC Team` });
  }
  revalidatePath("/admin/lois");
  revalidatePath(`/marketplace/${loi.projectId}`);
}

/** Confirms or declines an NDA or full-diligence request. */
export async function reviewDealStep(f: FormData) {
  const admin = await requireAdmin();
  const status = String(f.get("status")); // APPROVED | DECLINED
  if (status !== "APPROVED" && status !== "DECLINED") return;
  const d = await db.dealStep.update({ where: { id: String(f.get("id")) }, data: { status, reviewedAt: new Date() }, include: { project: true, investor: true } });
  const what = d.step === "NDA" ? "NDA" : "full diligence access";
  await db.activity.create({ data: { investorId: d.investorId, projectId: d.projectId, kind: "SYSTEM", by: admin.name, body: `${what} for ${d.project.code} ${status.toLowerCase()}.` } });
  if (status === "APPROVED") await touchInterest(d.investorId, d.projectId, d.step === "NDA" ? "NDA" : "DILIGENCE", admin.name);
  revalidatePath("/admin/investors", "layout");
  if (status === "APPROVED") {
    const next = d.step === "NDA"
      ? "Your NDA has been confirmed. The confidential project details and NDA-level documents are now open, and you can submit a letter of interest."
      : "Full diligence access is confirmed. The complete data room is now open.";
    await sendEmail({ to: d.investor.email, toName: d.investor.name, fromUserId: admin.id, investorId: d.investorId, subject: `${d.project.code}: ${d.step === "NDA" ? "NDA confirmed" : "Data room fully open"}`, text: `Hi ${d.investor.name},\n\n${next}\n\nOpen ${d.project.title} in your DEAC Marketplace portal to continue.\n\n— DEAC Team` });
  }
  revalidatePath("/admin/lois");
  revalidatePath(`/marketplace/${d.projectId}`);
}

export async function updateAnalysisRequest(f: FormData) {
  await requireAdmin();
  await db.analysisRequest.update({ where: { id: String(f.get("id")) }, data: { status: String(f.get("status")), deliverableUrl: s(f, "deliverableUrl") } });
  revalidatePath("/admin/requests");
}

// ---------- Outreach ----------
export type Segment = { stages?: string[]; states?: string[]; regions?: string[]; dealTypes?: string[]; investorTypes?: string[]; tags?: string };

export async function segmentInvestors(seg: Segment) {
  await requireAdmin();
  const all = await db.investor.findMany({ where: seg.stages?.length ? { stage: { in: seg.stages } } : {} });
  const has = (csvField: string, wanted?: string[]) => !wanted?.length || csvField.split(",").some((x) => wanted.includes(x.trim()));
  return all.filter(
    (i) =>
      (!seg.regions?.length || marketsOverlap(csvList(i.preferredStates), csvList(i.preferredRegions), seg.regions)) &&
      (!seg.states?.length || seg.states.some((st) => marketMatches(csvList(i.preferredStates), csvList(i.preferredRegions), st))) &&
      has(i.dealTypes, seg.dealTypes) &&
      (!seg.investorTypes?.length || (i.investorType && seg.investorTypes.includes(i.investorType))) &&
      (!seg.tags || i.tags.toLowerCase().includes(seg.tags.toLowerCase())),
  );
}

export async function createCampaign(f: FormData) {
  await requireAdmin();
  const segment: Segment = { stages: f.getAll("stages").map(String), states: f.getAll("states").map(String), regions: f.getAll("regions").map(String), dealTypes: f.getAll("dealTypes").map(String), investorTypes: f.getAll("investorTypes").map(String), tags: s(f, "tags") ?? undefined };
  const c = await db.campaign.create({ data: { name: s(f, "name") ?? "Campaign", subject: s(f, "subject") ?? "", body: s(f, "body") ?? "", segment: JSON.stringify(segment) } });
  redirect(`/admin/outreach/${c.id}`);
}

export async function sendCampaign(f: FormData) {
  const admin = await requireAdmin();
  const c = await db.campaign.findUniqueOrThrow({ where: { id: String(f.get("id")) } });
  if (c.status === "SENT") return;
  const recipients = await segmentInvestors(JSON.parse(c.segment));
  const settings = await emailSettings();
  for (const inv of recipients) {
    const fill = (t: string) => t.replaceAll("{{name}}", inv.name.split(" ")[0]).replaceAll("{{firm}}", inv.firm ?? "your firm");
    const res = await sendEmail({ to: inv.email, subject: fill(c.subject), text: fill(c.body), html: campaignHtml(fill(c.body), settings) });
    await db.campaignRecipient.create({ data: { campaignId: c.id, investorId: inv.id, status: res.status, error: res.error } });
    await db.activity.create({ data: { investorId: inv.id, kind: "EMAIL", body: `Campaign: ${c.subject}`, by: admin.name } });
    await db.investor.update({ where: { id: inv.id }, data: { lastContactAt: new Date(), stage: inv.stage === "PROSPECT" ? "CONTACTED" : inv.stage } });
  }
  await db.campaign.update({ where: { id: c.id }, data: { status: "SENT", sentAt: new Date() } });
  revalidatePath(`/admin/outreach/${c.id}`);
}

// ---------- Team (DEAC admin logins) ----------
export async function addTeamAdmin(_: unknown, f: FormData) {
  const admin = await requireTeamAdmin();
  const email = s(f, "email")?.toLowerCase();
  const name = s(f, "name");
  const password = String(f.get("password") ?? "");
  const level = s(f, "staffLevel") ?? "ADMIN";
  const managerId = s(f, "managerId");
  if (!email || !name || password.length < 10) return { error: "Name, email and a temporary password of at least 10 characters are required." };
  const existing = await db.user.findUnique({ where: { email } });
  if (existing && existing.role !== "ADMIN") return { error: "That email belongs to an investor or developer account. Use a different email for the team login." };
  if (existing) return { error: "That person is already on the team." };
  const team = await getTeam();
  const problem = checkStaffChange([...team, { id: "new", name, staffLevel: level, managerId }], { id: "new", staffLevel: level, managerId });
  if (problem) return { error: problem };
  await db.user.create({ data: { email, name, passwordHash: await hashPassword(password), role: "ADMIN", status: "APPROVED", staffLevel: level, managerId } });
  await sendEmail({ to: email, toName: name, ...(await welcomeEmail("TEAM_LOGIN", { firstName: name.split(" ")[0], email, sender: admin.name })) });
  revalidatePath("/admin/team");
  return { ok: true };
}

/** Changes a team member's access level (Admin / Manager / Support) and who they report to. */
export async function updateTeamMember(_: unknown, f: FormData) {
  await requireTeamAdmin();
  const id = String(f.get("id"));
  const level = s(f, "staffLevel") ?? "";
  const managerId = s(f, "managerId");
  const team = await getTeam();
  if (!team.some((u) => u.id === id)) return { error: "That person is not on the team." };
  const problem = checkStaffChange(team, { id, staffLevel: level, managerId });
  if (problem) return { error: problem };
  await db.user.update({ where: { id }, data: { staffLevel: level, managerId } });
  revalidatePath("/admin", "layout");
  return { ok: true };
}

export async function removeTeamAdmin(f: FormData) {
  const admin = await requireTeamAdmin();
  const id = String(f.get("id"));
  if (id === admin.id) return; // can't remove yourself, so an Admin always stays
  // Their tasks become unassigned (Admins see them) and their reports lose their manager.
  await db.user.delete({ where: { id } });
  revalidatePath("/admin", "layout");
}

export async function changeOwnPassword(_: unknown, f: FormData) {
  const admin = await requireAdmin();
  const current = String(f.get("current") ?? "");
  const next = String(f.get("next") ?? "");
  if (next.length < 10) return { error: "New password must be at least 10 characters." };
  if (!(await checkPassword(current, admin.passwordHash))) return { error: "Current password is incorrect." };
  await db.user.update({ where: { id: admin.id }, data: { passwordHash: await hashPassword(next) } });
  return { ok: true };
}

// ---------- Scoring settings ----------
/** Re-scores every listing that has saved calculator inputs. Returns how many changed. */
async function rescoreAll(cfg: ScoringConfig) {
  const ps = await db.project.findMany({ where: { valuationInputs: { not: null }, valueScore: { not: null } }, select: { id: true, valuationInputs: true, valueScore: true } });
  let changed = 0;
  for (const p of ps) {
    const inputs = parseInputs(p.valuationInputs);
    if (!inputs) continue;
    const score = evaluate(inputs, cfg).score;
    if (score === p.valueScore) continue;
    await db.project.update({ where: { id: p.id }, data: { valueScore: score } });
    changed++;
  }
  return { scored: ps.length, changed };
}

async function storeScoring(cfg: ScoringConfig, by: string) {
  const config = JSON.stringify(cfg);
  await db.scoringSettings.upsert({ where: { id: "default" }, create: { id: "default", config, updatedBy: by }, update: { config, updatedBy: by } });
  const res = await rescoreAll(cfg);
  revalidatePath("/admin", "layout"); // scores and Buy/Negotiate labels show across the admin area
  return res;
}

type ScoringState = { error?: string; ok?: string } | undefined;

/** Saves the scoring model from Admin → Scoring settings and re-scores saved listings. */
export async function saveScoring(_: ScoringState, f: FormData): Promise<ScoringState> {
  const admin = await requireAdmin();
  let cfg: ScoringConfig;
  try { cfg = normalizeScoring(JSON.parse(String(f.get("config") ?? ""))); } catch { return { error: "Could not read the settings. Reload the page and try again." }; }
  if (cfg.thresholds.negotiate > cfg.thresholds.buy) return { error: "The Negotiate threshold can't be higher than the Buy threshold." };
  const { scored, changed } = await storeScoring(cfg, admin.name);
  return { ok: `Scoring saved. ${scored ? `Re-scored ${scored} listing${scored === 1 ? "" : "s"} (${changed} changed).` : "No listings have saved scores yet."}` };
}

// ---------- Developer CRM funnels ----------
type PipelineState = { error?: string; ok?: string; config?: PipelineConfig } | undefined;

/**
 * Saves the Kanban columns for each deal type (Developer CRM → Edit funnels).
 * Projects sitting in a column that was removed move to the first column of their funnel.
 */
export async function savePipeline(_: PipelineState, f: FormData): Promise<PipelineState> {
  const admin = await requireAdmin();
  let cfg: PipelineConfig;
  try { cfg = normalizePipeline(JSON.parse(String(f.get("config") ?? ""))); } catch { return { error: "Could not read the funnels. Reload the page and try again." }; }
  const config = JSON.stringify(cfg);
  await db.pipelineSettings.upsert({ where: { id: "default" }, create: { id: "default", config, updatedBy: admin.name }, update: { config, updatedBy: admin.name } });

  const projects = await db.project.findMany({ select: { id: true, dealType: true, pipelineStage: true, developer: { select: { stage: true } } } });
  let moved = 0;
  for (const p of projects) {
    const now = projectStage(cfg, p, p.developer.stage);
    if (p.pipelineStage === now) continue;
    // Write the column down (also for older projects that followed their developer) so a removed column added back later doesn't pull tiles back.
    await db.project.update({ where: { id: p.id }, data: { pipelineStage: now } });
    if ((p.pipelineStage ?? p.developer.stage) !== now) moved++;
  }
  const companyStages = allStages(cfg);
  const orphans = await db.developer.updateMany({ where: { projects: { none: {} }, stage: { notIn: companyStages.map((s) => s.value) } }, data: { stage: companyStages[0].value } });
  revalidatePath("/admin", "layout");
  const n = moved + orphans.count;
  return { config: cfg, ok: `Funnels saved.${n ? ` ${n} tile${n === 1 ? "" : "s"} moved to a first column because their column was removed.` : ""}` };
}
