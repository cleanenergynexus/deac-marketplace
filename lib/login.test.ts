import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCESS_EVENTS, INVESTOR_LOGINS, nextLogin, parseLogin } from "./login";

test("transition table", () => {
  const table: Record<string, Record<string, string | null>> = {
    "(none)": { APPLIED: "PENDING", INVITED: "APPROVED", APPROVED: null, DECLINED: null, INFO_REQUESTED: null, RESUBMITTED: null },
    PENDING: { APPLIED: null, INVITED: null, APPROVED: "APPROVED", DECLINED: "REJECTED", INFO_REQUESTED: "INFO_REQUESTED", RESUBMITTED: null },
    INFO_REQUESTED: { APPLIED: null, INVITED: null, APPROVED: "APPROVED", DECLINED: "REJECTED", INFO_REQUESTED: "INFO_REQUESTED", RESUBMITTED: "PENDING" },
    APPROVED: { APPLIED: null, INVITED: "APPROVED", APPROVED: null, DECLINED: "REJECTED", INFO_REQUESTED: "INFO_REQUESTED", RESUBMITTED: null },
    REJECTED: { APPLIED: null, INVITED: null, APPROVED: "APPROVED", DECLINED: null, INFO_REQUESTED: "INFO_REQUESTED", RESUBMITTED: null },
  };
  for (const from of [null, ...INVESTOR_LOGINS])
    for (const ev of ACCESS_EVENTS) assert.equal(nextLogin(from, ev), table[from ?? "(none)"][ev], `${from} → ${ev}`);
});

test("resubmitting twice, or after an approval, does nothing", () => {
  const held = nextLogin("APPROVED", "INFO_REQUESTED")!;
  const back = nextLogin(held, "RESUBMITTED")!;
  assert.equal(back, "PENDING");
  assert.equal(nextLogin(back, "RESUBMITTED"), null);
  assert.equal(nextLogin(nextLogin(held, "APPROVED")!, "RESUBMITTED"), null);
});

test("unknown stored status fails loudly", () => {
  assert.equal(parseLogin("APPROVED"), "APPROVED");
  assert.throws(() => parseLogin("SUSPENDED"));
});
