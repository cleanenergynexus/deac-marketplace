"use client";
import { useActionState, useEffect, useState } from "react";
import { saveNdaExpiry } from "@/app/actions/nda";
import { NDA_TERM_YEARS } from "@/lib/nda";

/** "Change" next to an NDA's renewal date: pick a new date, or clear it to go back to the default. */
export function NdaExpiryEditor({ ndaRef, value, signedOn }: { ndaRef: string; value: string; signedOn: string }) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState(saveNdaExpiry, undefined);
  useEffect(() => { if (state?.ok) setOpen(false); }, [state]);
  if (!open) return <button type="button" className="text-xs text-brand-600 hover:underline" onClick={() => setOpen(true)}>Change</button>;
  return (
    <form action={action} className="mt-1 space-y-1">
      <input type="hidden" name="ref" value={ndaRef} />
      <div className="flex items-center gap-2">
        <input type="date" name="expiresAt" defaultValue={value} min={signedOn} aria-label="Renewal date" className="input w-40 py-1 text-sm" />
        <button className="btn px-3 py-1" disabled={pending}>{pending ? "Saving…" : "Save"}</button>
        <button type="button" className="text-xs text-slate-500 hover:underline" onClick={() => setOpen(false)} disabled={pending}>Cancel</button>
      </div>
      <p className="text-[11px] text-slate-500">Clear the date to go back to {NDA_TERM_YEARS} year after signing.</p>
      {state?.error && <p className="rounded bg-red-50 p-1.5 text-xs text-red-700">{state.error}</p>}
    </form>
  );
}
