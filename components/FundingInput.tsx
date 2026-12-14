"use client";
import { useLayoutEffect, useRef, useState } from "react";
import { formatFundingInput, fundingInputError, fundingInputText, SEEKING_BID_LABEL } from "@/lib/funding";

type Props = {
  name?: string;
  /** Stored column value (null = Seeking Bid), or a draft string ("SEEKING_BID", "12500000" or ""). */
  defaultValue?: number | string | null;
  required?: boolean;
};

const LIST_ID = "funding-input-options";

/**
 * Funding amount / asking price: type a dollar amount (shown as 1,000,000) or the words "Seeking Bid" when the
 * listing names no price. Submits what is typed; the server reads it with lib/funding.ts readFunding.
 */
export function FundingInput({ name = "fundingNeeded", defaultValue, required }: Props) {
  const [text, setText] = useState(() => fundingInputText(defaultValue));
  const ref = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);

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
    <>
      <input
        ref={ref}
        name={name}
        value={text}
        required={required}
        placeholder={`Amount or ${SEEKING_BID_LABEL}`}
        list={LIST_ID}
        autoComplete="off"
        className="input"
        onChange={(e) => {
          const raw = e.target.value;
          const next = formatFundingInput(raw);
          if (!/[a-z]/i.test(raw)) caret.current = raw.slice(0, e.target.selectionStart ?? raw.length).replace(/[^\d.]/g, "").length;
          setText(next);
        }}
      />
      <datalist id={LIST_ID}><option value={SEEKING_BID_LABEL} /></datalist>
    </>
  );
}
