import { test } from "node:test";
import assert from "node:assert/strict";
import { RENEWAL_NOTICE_DAYS, checkExpiry, defaultExpiry, masterNdaChange, ndaExpiry, noticeFor, noticeKey, parseDay, parseNdaRef, renewal, renewalLabel } from "./nda";

const signed = new Date("2026-03-10T15:00:00Z");

test("an NDA renews one year after signing unless the team set a date", () => {
  assert.equal(defaultExpiry(signed).toISOString(), "2027-03-10T15:00:00.000Z");
  assert.equal(ndaExpiry({ signedAt: signed, expiresAt: null }).toISOString(), "2027-03-10T15:00:00.000Z");
  const set = new Date("2027-06-01T12:00:00Z");
  assert.equal(ndaExpiry({ signedAt: signed, expiresAt: set }), set);
});

test("renewal phase: active, due within the notice window, expired on the date", () => {
  const e = new Date("2027-03-10T12:00:00Z");
  assert.equal(renewal(e, new Date("2027-01-01T00:00:00Z")).phase, "ACTIVE");
  const soon = renewal(e, new Date(e.getTime() - RENEWAL_NOTICE_DAYS * 86_400_000));
  assert.deepEqual(soon, { phase: "DUE_SOON", daysLeft: RENEWAL_NOTICE_DAYS });
  assert.deepEqual(renewal(e, e), { phase: "EXPIRED", daysOver: 0 });
  assert.equal(renewalLabel(renewal(e, e)), "Expired today");
  assert.equal(renewalLabel(renewal(e, new Date("2027-03-13T12:00:00Z"))), "Expired 3 days ago");
  assert.equal(noticeFor(renewal(e, new Date("2027-01-01"))), null);
  assert.equal(noticeFor(soon), "DUE_SOON");
});

test("notice keys change when the renewal date does, so a renewed NDA is told about again", () => {
  const ref = { kind: "LISTING" as const, id: "abc" };
  const a = noticeKey(ref, new Date("2027-03-10T15:00:00Z"), "DUE_SOON");
  assert.equal(a, "LISTING:abc:2027-03-10:DUE_SOON");
  assert.equal(noticeKey(ref, new Date("2027-03-10T01:00:00Z"), "DUE_SOON"), a);
  assert.notEqual(noticeKey(ref, new Date("2028-03-10T15:00:00Z"), "DUE_SOON"), a);
  assert.notEqual(noticeKey(ref, new Date("2027-03-10T15:00:00Z"), "EXPIRED"), a);
});

test("NDA refs round-trip and reject anything else", () => {
  assert.deepEqual(parseNdaRef("MASTER:ck1"), { kind: "MASTER", id: "ck1" });
  assert.equal(parseNdaRef("OTHER:ck1"), null);
  assert.equal(parseNdaRef("MASTER:"), null);
  assert.equal(parseNdaRef(null), null);
});

test("the team's renewal date must be a real date after signing; blank or the default day clears it", () => {
  assert.deepEqual(checkExpiry(signed, ""), { ok: true, expiresAt: null });
  assert.deepEqual(checkExpiry(signed, "2027-03-10"), { ok: true, expiresAt: null });
  assert.deepEqual(checkExpiry(signed, "2027-06-01"), { ok: true, expiresAt: new Date("2027-06-01T12:00:00Z") });
  assert.equal(checkExpiry(signed, "2026-03-01").ok, false);
  assert.equal(checkExpiry(signed, "2027-02-30").ok, false);
  assert.equal(parseDay("2027-02-30"), null);
});

test("master NDA date on the investor form: blank takes it off, same day keeps it, a new day re-signs", () => {
  const before = new Date("2026-03-10T15:00:00Z");
  assert.deepEqual(masterNdaChange(null, null), {});
  assert.deepEqual(masterNdaChange(before, null), { ndaSignedAt: null, ndaExpiresAt: null, ndaSigned: false });
  assert.deepEqual(masterNdaChange(before, parseDay("2026-03-10")), {});
  const typed = parseDay("2026-12-01")!;
  assert.deepEqual(masterNdaChange(before, typed), { ndaSignedAt: typed, ndaExpiresAt: null });
});
