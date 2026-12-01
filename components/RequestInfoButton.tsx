"use client";
import { useState } from "react";
import { requestInvestorInfo } from "@/app/actions/login";
import { ActionForm } from "@/components/ActionForm";
import { DEFAULT_INFO_REQUEST } from "@/lib/login";

/**
 * "Request info": the team writes what they need, the investor is emailed and their login goes on hold (Info requested)
 * until they answer. From an NDA row, pass projectId so that listing's NDA goes back to waiting.
 */
export function RequestInfoButton({ investorId, name, projectId, className = "btn-ghost px-3 py-1.5" }: { investorId: string; name: string; projectId?: string; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative inline-block text-left">
      <button type="button" className={className} onClick={() => setOpen((o) => !o)} aria-expanded={open}>Request info</button>
      {open && (
        <div className="absolute right-0 z-20 mt-2 w-[min(28rem,calc(100vw-2rem))] rounded-lg border border-slate-200 bg-white p-4 text-left shadow-lg">
          <div className="flex items-start justify-between gap-2">
            <div className="text-sm font-semibold text-slate-900">Ask {name} for more information</div>
            <button type="button" onClick={() => setOpen(false)} className="text-slate-400 hover:text-slate-700" aria-label="Close">×</button>
          </div>
          <p className="mt-1 text-xs text-slate-500">They&apos;re emailed this message and their marketplace access is paused until they answer from their login.{projectId ? " This listing's NDA goes back to waiting for review." : ""}</p>
          <ActionForm action={requestInvestorInfo} submitLabel="Send and put on hold" success={<>Sent. {name} is on hold until they answer; you&apos;ll get a task when they do.</>} className="mt-3">
            <input type="hidden" name="investorId" value={investorId} />
            {projectId && <input type="hidden" name="projectId" value={projectId} />}
            <textarea name="message" required rows={6} defaultValue={DEFAULT_INFO_REQUEST} aria-label="What you need from them" className="input text-sm" />
          </ActionForm>
        </div>
      )}
    </div>
  );
}
