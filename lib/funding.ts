// A listing's funding amount / asking price: either a dollar figure or "Seeking Bid" (the seller names no price and
// takes offers). Stored in the one nullable column Project.fundingNeeded: null is Seeking Bid, a number is dollars
// (0 = not stated, shown as "—"). Every reader goes through fundingOf / fundingLabel and every writer through
// readFunding / fundingColumn, so the column never needs a second flag beside it.
import { usd } from "./format";
import { assertNever } from "./tasks";

export type Funding = { kind: "AMOUNT"; usd: number } | { kind: "SEEKING_BID" };

export const SEEKING_BID_LABEL = "Seeking Bid";
/** The value a funding form field submits for Seeking Bid (FundingInput, listing CSV/import drafts). */
export const SEEKING_BID_VALUE = "SEEKING_BID";

export const fundingOf = (column: number | null): Funding => (column == null ? { kind: "SEEKING_BID" } : { kind: "AMOUNT", usd: column });

export function fundingColumn(f: Funding): number | null {
  switch (f.kind) {
    case "AMOUNT": return f.usd;
    case "SEEKING_BID": return null;
    default: return assertNever(f);
  }
}

/** "Seeking Bid", "$85M" (or "$85,000,000" when not compact), or `empty` when no amount was stated. */
export function fundingLabel(column: number | null, { compact = true, empty = "—" }: { compact?: boolean; empty?: string } = {}): string {
  const f = fundingOf(column);
  switch (f.kind) {
    case "SEEKING_BID": return SEEKING_BID_LABEL;
    case "AMOUNT": return f.usd ? usd(f.usd, compact) : empty;
    default: return assertNever(f);
  }
}

/** The dollar figure, or 0 for Seeking Bid. For totals ("capital sought") and the valuation's asking price. */
export const fundingDollars = (column: number | null) => column ?? 0;

/** True when the listing says something about funding: a dollar figure or Seeking Bid. */
export const fundingStated = (column: number | null) => column == null || column > 0;

/**
 * Reads a submitted funding value (trust boundary): "SEEKING_BID" (any case, or the words "seeking bid"), or a dollar
 * amount with optional $ and commas. Returns undefined when it is empty or neither.
 */
export function readFunding(raw: unknown): Funding | undefined {
  const v = typeof raw === "string" ? raw.trim() : raw == null ? "" : String(raw);
  if (!v) return undefined;
  if (/^(seeking[\s_-]*bids?|bids?|open to (bids|offers))$/i.test(v)) return { kind: "SEEKING_BID" };
  const n = Number(v.replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && n >= 0 ? { kind: "AMOUNT", usd: n } : undefined;
}

/** The form value for a stored funding column: "SEEKING_BID" or the plain number. */
export const fundingFormValue = (column: number | null) => (column == null ? SEEKING_BID_VALUE : String(column));


/** The funding column from a submitted form field (FundingInput). An empty or unreadable value gives `fallback`. */
export function fundingFromForm(f: FormData, fallback: number | null = 0, key = "fundingNeeded"): number | null {
  const read = readFunding(f.get(key));
  return read ? fundingColumn(read) : fallback;
}
