"use server";
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { importerEnabled } from "@/lib/extract";
import { cleanName, uniqueName } from "@/lib/dataroom";
import { storageMode } from "@/lib/storage";
import { generatedFolder, putGeneratedFile } from "@/lib/generated-files";
import { runWizard } from "@/lib/wizard-run";
import { deckPdf, deckPptx, documentPdf } from "@/lib/wizard-export";
import { markdownTitle } from "@/lib/markdown";
import { dataRoomProjectId } from "@/lib/listing-links-db";
import { assertNever } from "@/lib/tasks";
import { KIND_INFO, effectiveStatus, isWizardKind, outputFileName, type SaveMode, type WizardKind, type WizardOptions } from "@/lib/wizard";

type Result = { error?: string };

// A wizard document belongs to one listing (WizardDocument.projectId). Linked listings (Sale / Lease / Financing)
// share their original's data room, so sources are read from, and files saved into, that data room.
const paths = async (listingId: string, docId?: string) => {
  revalidatePath(`/admin/projects/${await dataRoomProjectId(listingId)}/data-room`);
  revalidatePath(`/admin/projects/${listingId}/data-room/wizard`);
  if (docId) revalidatePath(`/admin/projects/${listingId}/data-room/wizard/${docId}`);
};

const NOT_SET_UP = "The Document Wizard needs an Anthropic API key: add ANTHROPIC_API_KEY in Vercel → Settings → Environment Variables, then redeploy.";

export type StartInput = { projectId: string; kind: string; title: string; fileIds: string[]; options: WizardOptions };

/** Starts writing a document. Claude works after the response, so the page can show progress. */
export async function startWizard(input: StartInput): Promise<Result & { id?: string }> {
  const admin = await requireAdmin();
  if (!importerEnabled()) return { error: NOT_SET_UP };
  if (!isWizardKind(input.kind)) return { error: "Pick a document type." };
  const kind: WizardKind = input.kind;
  const options: WizardOptions = {
    anonymous: !!input.options.anonymous,
    webResearch: !!input.options.webResearch,
    instructions: String(input.options.instructions ?? "").slice(0, 8000),
    audience: String(input.options.audience ?? "").slice(0, 300),
  };
  if (kind === "CUSTOM" && !options.instructions.trim()) return { error: "Describe the report you want in the brief." };
  const project = await db.project.findUnique({ where: { id: input.projectId }, select: { id: true, code: true } });
  if (!project) return { error: "Project not found." };
  const room = await dataRoomProjectId(project.id);
  const files = await db.dataRoomFile.findMany({ where: { projectId: room, id: { in: input.fileIds } }, select: { id: true } });
  const ids = input.fileIds.filter((id) => files.some((f) => f.id === id));
  if (!ids.length && !options.webResearch && kind !== "CUSTOM") return { error: "Pick at least one data room file, or turn on web research." };

  const title = cleanName(input.title) || (kind === "CUSTOM" ? "Custom report" : `${project.code} ${KIND_INFO[kind].label}`);
  const doc = await db.wizardDocument.create({
    data: { projectId: project.id, kind, title, options: JSON.stringify(options), sourceIds: JSON.stringify(ids), createdBy: admin.name },
  });
  after(() => runWizard(doc.id));
  await paths(project.id);
  return { id: doc.id };
}

/** Writes the document again with the same files and settings (replaces the draft text). */
export async function regenerateWizard(docId: string): Promise<Result> {
  await requireAdmin();
  if (!importerEnabled()) return { error: NOT_SET_UP };
  const doc = await db.wizardDocument.findUnique({ where: { id: docId }, select: { projectId: true, status: true, updatedAt: true } });
  if (!doc) return { error: "This draft was deleted." };
  if (effectiveStatus(doc.status, doc.updatedAt) === "GENERATING") return { error: "Claude is still writing it." };
  await db.wizardDocument.update({ where: { id: docId }, data: { status: "GENERATING", error: null } });
  after(() => runWizard(docId));
  await paths(doc.projectId, docId);
  return {};
}

const draftTitle = (title: string, markdown: string) => cleanName(title) || markdownTitle(markdown) || "Untitled";

export async function saveDraft(docId: string, input: { title: string; markdown: string }): Promise<Result> {
  await requireAdmin();
  const doc = await db.wizardDocument.findUnique({ where: { id: docId }, select: { projectId: true, status: true, updatedAt: true } });
  if (!doc) return { error: "This draft was deleted." };
  if (effectiveStatus(doc.status, doc.updatedAt) === "GENERATING") return { error: "Wait until Claude has finished writing." };
  const markdown = input.markdown.slice(0, 500_000);
  await db.wizardDocument.update({ where: { id: docId }, data: { title: draftTitle(input.title, markdown), markdown, status: "READY", error: null } });
  await paths(doc.projectId, docId);
  return {};
}

/** Folder the document is filed in: an existing matching top-level folder, or a new one. */
const targetFolder = (roomId: string, kind: WizardKind) => generatedFolder(roomId, KIND_INFO[kind].folderMatch, KIND_INFO[kind].folder);

/**
 * Saves the editor's text into the data room as PDF (plus PowerPoint for pitch decks).
 * - "overwrite": this draft takes the text and its files are written (replaced in place, keeping their ids and
 *   listing sharing; created the first time).
 * - "new": a new draft takes the text and gets new files; this draft and its saved files stay as they were.
 * Nothing is ever replaced unless the person chose "overwrite" on a draft of this listing.
 */
export async function saveToDataRoom(docId: string, input: { mode: SaveMode; title: string; markdown: string }): Promise<Result & { docId?: string }> {
  const admin = await requireAdmin();
  if (storageMode() === "missing") return { error: "File storage isn't connected yet. See the data room page for the one-time setup." };
  const doc = await db.wizardDocument.findUnique({ where: { id: docId } });
  if (!doc) return { error: "This draft was deleted." };
  if (effectiveStatus(doc.status, doc.updatedAt) === "GENERATING") return { error: "Wait until Claude has finished writing." };
  const markdown = input.markdown.slice(0, 500_000);
  if (!markdown.trim()) return { error: "There is no text to save yet." };
  const title = draftTitle(input.title, markdown);

  let target: { id: string; fileId: string | null; pptxFileId: string | null };
  switch (input.mode) {
    case "overwrite":
      await db.wizardDocument.update({ where: { id: doc.id }, data: { title, markdown, status: "READY", error: null } });
      target = doc;
      break;
    case "new": {
      const siblings = await db.wizardDocument.findMany({ where: { projectId: doc.projectId, kind: doc.kind, NOT: { id: doc.id } }, select: { title: true } });
      const copy = await db.wizardDocument.create({
        data: {
          projectId: doc.projectId, kind: doc.kind, status: "READY", markdown, options: doc.options, sourceIds: doc.sourceIds,
          sourceNotes: doc.sourceNotes, webSources: doc.webSources, createdBy: admin.name,
          title: uniqueName(title, [doc.title, ...siblings.map((x) => x.title)]),
        },
      });
      target = { id: copy.id, fileId: null, pptxFileId: null };
      break;
    }
    default: return assertNever(input.mode);
  }

  const listing = await db.project.findUnique({ where: { id: doc.projectId }, select: { code: true } });
  if (!listing) return { error: "Listing not found." };
  const room = await dataRoomProjectId(doc.projectId);
  const kind = doc.kind as WizardKind;
  const meta = { kindLabel: KIND_INFO[kind].label, code: listing.code };
  try {
    const folderId = await targetFolder(room, kind);
    const pdf = kind === "DECK" ? await deckPdf(markdown, meta) : await documentPdf(markdown, meta);
    const fileId = await putGeneratedFile(room, target.fileId, folderId, outputFileName(listing.code, kind, title, "pdf"), pdf, "application/pdf", admin.name);
    let pptxFileId = target.pptxFileId;
    if (kind === "DECK") {
      const pptx = await deckPptx(markdown, meta);
      pptxFileId = await putGeneratedFile(room, target.pptxFileId, folderId, outputFileName(listing.code, kind, title, "pptx"), pptx, "application/vnd.openxmlformats-officedocument.presentationml.presentation", admin.name);
    }
    await db.wizardDocument.update({ where: { id: target.id }, data: { fileId, pptxFileId, savedAt: new Date() } });
    await paths(doc.projectId, doc.id);
    revalidatePath(`/marketplace/${doc.projectId}`);
    return { docId: target.id };
  } catch (e) {
    console.error("Saving wizard document failed", e);
    // A "new" draft whose files failed stays as an unsaved draft the person can open and save again.
    return { error: e instanceof Error ? e.message : "Couldn't save the file.", docId: target.id === doc.id ? undefined : target.id };
  }
}

/** Deletes the draft. Files already saved to the data room stay there. */
export async function deleteWizardDoc(docId: string): Promise<Result> {
  await requireAdmin();
  const doc = await db.wizardDocument.findUnique({ where: { id: docId }, select: { projectId: true } });
  if (!doc) return {};
  await db.wizardDocument.delete({ where: { id: docId } });
  await paths(doc.projectId);
  return {};
}
