"use client";
import { useState } from "react";
import { MoneyInput } from "@/components/MoneyInput";
import { SEEKING_BID_LABEL, SEEKING_BID_VALUE } from "@/lib/funding";

type Props = {
  name?: string;
  /** Stored column value (null = Seeking Bid), or a form draft string ("SEEKING_BID", "12500000" or ""). */
  defaultValue?: number | string | null;
  required?: boolean;
};

/**
 * Funding amount / asking price: a dollar amount, or tick "Seeking Bid" when the listing names no price.
 * Submits one field: the amount, or "SEEKING_BID" (read on the server with lib/funding.ts readFunding).
 */
export function FundingInput({ name = "fundingNeeded", defaultValue, required }: Props) {
  const startBid = defaultValue === null || defaultValue === SEEKING_BID_VALUE;
  const [bid, setBid] = useState(startBid);
  const amount = startBid || defaultValue == null ? "" : String(defaultValue);
  return (
    <div className="flex items-center gap-3">
      {bid
        ? <><input type="hidden" name={name} value={SEEKING_BID_VALUE} /><input className="input flex-1 bg-slate-50 text-slate-500" value={SEEKING_BID_LABEL} readOnly tabIndex={-1} aria-label="Funding amount" /></>
        : <div className="flex-1"><MoneyInput name={name} defaultValue={amount} required={required} /></div>}
      {/* Detached from the form so React's reset after a save does not untick it (see MarketPicker). */}
      <label className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm text-slate-700">
        <input type="checkbox" form="funding-detached" checked={bid} onChange={(e) => setBid(e.target.checked)} />
        {SEEKING_BID_LABEL}
      </label>
    </div>
  );
}
