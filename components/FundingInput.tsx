"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatFundingInput, fundingInputError, fundingInputText, SEEKING_BID_LABEL } from "@/lib/funding";

type Props = {
  name?: string;
  /** Stored column value (null = Seeking Bid), or a draft string ("SEEKING_BID", "12500000" or ""). */
  defaultValue?: number | string | null;
  required?: boolean;
};

/**
 * Funding amount / asking price: type a dollar amount (shown as 1,000,000) or the words "Seeking Bid" when the
 * listing names no price, or pick Seeking Bid from the box's dropdown. Submits what is typed; the server reads it
 * with lib/funding.ts readFunding.
 */
export function FundingInput({ name = "fundingNeeded", defaultValue, required }: Props) {
  const [text, setText] = useState(() => fundingInputText(defaultValue));
  const ref = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  // While the dropdown is open, a click elsewhere or Escape closes it. The listeners live only while it is open and
  // are removed on close and on unmount.
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc); };
  }, [open]);

  const pick = (next: string) => {
    setText(next);
    setOpen(false);
    ref.current?.focus();
  };

  // Keep the cursor after the same digit when the commas move (as MoneyInput does).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || caret.current == null || document.activeElement !== el) return;
    let digits = caret.current, pos = 0;
    while (pos < text.length && digits > 0) { if (/[\d.]/.test(text[pos])) digits--; pos++; }
    el.setSelectionRange(pos, pos);
    caret.current = null;
  }, [text]);

  // An unreadable entry ("abc") blocks the save with a message instead of saving as $0.
  useLayoutEffect(() => { ref.current?.setCustomValidity(fundingInputError(text)); }, [text]);

  return (
    <div ref={wrap} className="relative">
      <input
        ref={ref}
        name={name}
        value={text}
        required={required}
        placeholder={`Amount or ${SEEKING_BID_LABEL}`}
        autoComplete="off"
        className="input pr-9"
        onChange={(e) => {
          const raw = e.target.value;
          const next = formatFundingInput(raw);
          if (!/[a-z]/i.test(raw)) caret.current = raw.slice(0, e.target.selectionStart ?? raw.length).replace(/[^\d.]/g, "").length;
          setText(next);
        }}
        onKeyDown={(e) => { if (e.key === "ArrowDown" && e.altKey) { e.preventDefault(); setOpen(true); } }}
      />
      <button type="button" aria-label="Funding options" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((o) => !o)}
        className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-slate-500 hover:text-slate-800">
        <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4" aria-hidden><path d="M5.3 7.3a1 1 0 0 1 1.4 0L10 10.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 0-1.4Z" /></svg>
      </button>
      {open && (
        <ul role="listbox" className="absolute left-0 right-0 z-20 mt-1 overflow-hidden rounded-md border border-slate-200 bg-white py-1 text-sm shadow-lg">
          <li role="option" aria-selected={text === SEEKING_BID_LABEL}>
            <button type="button" onClick={() => pick(SEEKING_BID_LABEL)} className="block w-full px-3 py-2 text-left hover:bg-slate-100">{SEEKING_BID_LABEL}</button>
          </li>
          <li role="option" aria-selected={text !== SEEKING_BID_LABEL}>
            <button type="button" onClick={() => pick(text === SEEKING_BID_LABEL ? "" : text)} className="block w-full px-3 py-2 text-left text-slate-600 hover:bg-slate-100">Dollar amount (type it in the box)</button>
          </li>
        </ul>
      )}
    </div>
  );
}
