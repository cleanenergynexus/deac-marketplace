import { test } from "node:test";
import assert from "node:assert/strict";
import { fundingColumn, fundingDollars, fundingFormValue, fundingFromForm, fundingLabel, fundingOf, fundingStated, readFunding } from "./funding";

test("a listing shows Seeking Bid, a dollar amount, or a dash when no amount was stated", () => {
  assert.equal(fundingLabel(null), "Seeking Bid");
  assert.equal(fundingLabel(85_000_000), "$85.0M");
  assert.equal(fundingLabel(85_000_000, { compact: false }), "$85,000,000");
  assert.equal(fundingLabel(0), "—");
  assert.equal(fundingLabel(0, { empty: "not stated" }), "not stated");
});

test("Seeking Bid adds nothing to totals and counts as stated", () => {
  assert.equal(fundingDollars(null), 0);
  assert.equal(fundingDollars(12), 12);
  assert.equal(fundingStated(null), true);
  assert.equal(fundingStated(0), false);
  assert.equal(fundingStated(5), true);
});

test("form values read as Seeking Bid or dollars", () => {
  assert.deepEqual(readFunding("SEEKING_BID"), { kind: "SEEKING_BID" });
  assert.deepEqual(readFunding("Seeking bid"), { kind: "SEEKING_BID" });
  assert.deepEqual(readFunding("$12,500,000"), { kind: "AMOUNT", usd: 12_500_000 });
  assert.equal(readFunding(""), undefined);
  assert.equal(readFunding("lots"), undefined);
  assert.equal(readFunding("-5"), undefined);
});

test("the stored column round-trips through the form", () => {
  for (const column of [null, 0, 12_500_000]) {
    assert.equal(fundingColumn(readFunding(fundingFormValue(column))!), column);
    assert.deepEqual(fundingOf(column), column == null ? { kind: "SEEKING_BID" } : { kind: "AMOUNT", usd: column });
  }
  const f = new FormData();
  f.set("fundingNeeded", "SEEKING_BID");
  assert.equal(fundingFromForm(f), null);
  f.set("fundingNeeded", "4,000,000");
  assert.equal(fundingFromForm(f), 4_000_000);
  f.set("fundingNeeded", "");
  assert.equal(fundingFromForm(f, 7), 7); // an empty field keeps the fallback (Duplicate keeps the source's amount)
});
