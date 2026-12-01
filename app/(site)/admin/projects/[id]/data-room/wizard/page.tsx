import Link from "next/link";
import { notFound } from "next/navigation";
import { dataRoomProjectId, listingGroup } from "@/lib/listing-links-db";
import { dealShort } from "@/lib/listing-links";
import { db } from "@/lib/db";
import { importerEnabled } from "@/lib/extract";
import { DocumentWizard } from "@/components/DocumentWizard";
import { WizardDocList } from "@/components/WizardDocList";
import { PageHeader, Section } from "@/components/ui";

export const dynamic = "force-dynamic";
// Claude writes the document after this page's action responds; that work shares this time limit.
export const maxDuration = 300;

export default async function WizardPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Each listing has its own drafts. Linked listings (Sale / Lease / Financing of one project) read the
  // original listing's data room.
  const room = await dataRoomProjectId(id);
  const [p, r, group] = await Promise.all([
    db.project.findUnique({
      where: { id },
      select: {
        id: true, title: true, code: true,
        wizardDocs: { orderBy: { updatedAt: "desc" }, select: { id: true, kind: true, title: true, status: true, updatedAt: true, createdBy: true, savedAt: true } },
      },
    }),
    db.project.findUnique({
      where: { id: room },
      select: { dataRoomFolders: { select: { id: true, parentId: true, name: true } }, dataRoomFiles: { select: { id: true, folderId: true, name: true, size: true } } },
    }),
    listingGroup(id),
  ]);
  if (!p || !r) notFound();
  // Files any listing of the group generated start unticked as sources.
  const generated = await db.wizardDocument.findMany({ where: { projectId: { in: group.map((g) => g.id) } }, select: { fileId: true, pptxFileId: true } });
  const generatedIds = generated.flatMap((d) => [d.fileId, d.pptxFileId]).filter((x): x is string => !!x);

  return (
    <div className="space-y-4">
      <Link href={`/admin/projects/${room}/data-room?listing=${p.id}`} className="text-sm text-brand-600">← Data room</Link>
      <PageHeader title="Document Wizard" subtitle={<>{p.code} · {p.title}. Claude reads the files you pick from this data room (and, if you want, the web) and writes a first draft for this listing. You review and edit it, then save it into the data room as a PDF.</>} />
      {group.length > 1 && (
        <div className="rounded-lg border border-brand-200 bg-brand-50 p-4 text-sm">
          <p className="mb-2">🔗 This project is listed {group.length} ways. They share one data room, but each listing has its own teasers and reports.</p>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-slate-600">Write for:</span>
            {group.map((g) => (
              <Link key={g.id} href={`/admin/projects/${g.id}/data-room/wizard`}
                className={`rounded-full border px-3 py-1 text-xs font-medium ${g.id === p.id ? "border-brand-600 bg-brand-600 text-white" : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"}`}>
                {dealShort(g.dealType)} · {g.code}
              </Link>
            ))}
          </div>
        </div>
      )}
      <DocumentWizard key={p.id} projectId={p.id} code={p.code} folders={r.dataRoomFolders} files={r.dataRoomFiles} generatedIds={generatedIds} enabled={importerEnabled()} />
      <Section title={`Drafts for ${p.code}`}>
        <WizardDocList projectId={p.id} docs={p.wizardDocs} />
      </Section>
    </div>
  );
}
