import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS, attention, dedupeKey, effectiveActionStatus, effectiveRunStatus, gateScore, isDecidable, normalizeSettings, parsePayload, proposalBlocked,
  readinessChecklist, runsWithoutApproval, triage, type PipelineRow, type ReadinessFacts,
} from "./sales-agents";

const NOW = Date.UTC(2026, 11, 3, 12);
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000);

const row = (o: Partial<PipelineRow> = {}): PipelineRow => ({
  interestId: "i1", investorId: "inv1", investorName: "Ada", firm: "Fund", investorType: "PE", projectId: "p1", projectCode: "SC-001", projectTitle: "Site",
  dealType: "SALE", stage: "INTERESTED", stageLabel: "Interested", nextStage: { value: "TEASER_SENT", label: "Teaser Sent" }, stageSince: daysAgo(1),
  lastTouch: daysAgo(1), openTasks: 1, overdueTasks: 0, pendingReview: [], views7d: 0, downloads7d: 0, favorite: false, ...o,
});

test("a run left RUNNING past 15 minutes reads as failed; finished runs keep their status", () => {
  assert.equal(effectiveRunStatus("RUNNING", new Date(NOW - 60_000), NOW), "RUNNING");
  assert.equal(effectiveRunStatus("RUNNING", new Date(NOW - 16 * 60_000), NOW), "FAILED");
  assert.equal(effectiveRunStatus("DONE", new Date(NOW - 99 * 86_400_000), NOW), "DONE");
  assert.equal(effectiveRunStatus("BOGUS", new Date(NOW), NOW), "FAILED");
});

test("an action stuck EXECUTING (function killed) becomes retryable; done and rejected ones are final", () => {
  assert.equal(effectiveActionStatus("EXECUTING", new Date(NOW - 60_000), NOW), "EXECUTING");
  assert.equal(effectiveActionStatus("EXECUTING", new Date(NOW - 6 * 60_000), NOW), "FAILED");
  assert.ok(isDecidable("PROPOSED") && isDecidable("FAILED"));
  assert.ok(!isDecidable("DONE") && !isDecidable("REJECTED") && !isDecidable("EXECUTING"));
});

test("board moves always need a person; drafts and tasks follow the settings", () => {
  const all = { ...DEFAULT_SETTINGS, autoDrafts: true, autoTasks: true };
  assert.equal(runsWithoutApproval("MOVE_STAGE", all), false);
  assert.equal(runsWithoutApproval("DRAFT_EMAIL", all), true);
  assert.equal(runsWithoutApproval("DRAFT_EMAIL", { ...all, autoDrafts: false }), false);
  assert.equal(runsWithoutApproval("CREATE_TASK", { ...all, autoTasks: false }), false);
});

test("the same suggestion isn't repeated while one is open, or soon after a person decided", () => {
  assert.equal(proposalBlocked([], 7, NOW), false);
  assert.equal(proposalBlocked([{ status: "PROPOSED", updatedAt: daysAgo(30) }], 7, NOW), true);
  assert.equal(proposalBlocked([{ status: "FAILED", updatedAt: daysAgo(30) }], 7, NOW), true);
  assert.equal(proposalBlocked([{ status: "REJECTED", updatedAt: daysAgo(2) }], 7, NOW), true);
  assert.equal(proposalBlocked([{ status: "DONE", updatedAt: daysAgo(8) }], 7, NOW), false);
  assert.equal(dedupeKey("SCHEDULER", "DRAFT_EMAIL", "inv1", null), "SCHEDULER:DRAFT_EMAIL:inv1:-:");
});

test("stored payloads are read back only when they have the right shape", () => {
  const draft = { kind: "DRAFT_EMAIL", senderId: "u1", to: "a@b.com", toName: "A", cc: ["c@d.com", 4], subject: "Hi", body: "Text", recipient: { kind: "INVESTOR", id: "inv1" }, threadId: null, inReplyTo: null };
  assert.deepEqual(parsePayload(JSON.stringify(draft)), { ...draft, cc: ["c@d.com"] });
  assert.equal(parsePayload(JSON.stringify({ ...draft, recipient: { kind: "AGENT", id: "x" } })), null);
  assert.equal(parsePayload(JSON.stringify({ kind: "SEND_EMAIL", to: "a@b.com" })), null);
  assert.equal(parsePayload("not json"), null);
  assert.deepEqual(parsePayload(JSON.stringify({ kind: "MOVE_STAGE", interestId: "i1", fromStage: "A", toStage: "B" })), { kind: "MOVE_STAGE", interestId: "i1", fromStage: "A", toStage: "B", toLabel: "B" });
});

test("settings are clamped and default sensibly", () => {
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
  const s = normalizeSettings({ staleDays: "500", maxInvestors: 0, autoDrafts: false, ownerId: "" });
  assert.equal(s.staleDays, 90);
  assert.equal(s.maxInvestors, 1);
  assert.equal(s.autoDrafts, false);
  assert.equal(s.ownerId, null);
});

test("triage: quiet, recently touched tiles are left alone; waiting reviews and hot quiet investors come first", () => {
  const s = DEFAULT_SETTINGS;
  assert.equal(attention(row(), s, NOW).score, 0);
  const quiet = row({ interestId: "quiet", lastTouch: daysAgo(10) });
  const hot = row({ interestId: "hot", views7d: 4, downloads7d: 1, lastTouch: daysAgo(3) });
  const review = row({ interestId: "review", pendingReview: ["NDA"], overdueTasks: 1 });
  const never = row({ interestId: "never", lastTouch: null, openTasks: 0 });
  const picked = triage([row(), quiet, hot, review, never], s, 3, NOW);
  assert.deepEqual(picked.map((p) => p.row.interestId), ["review", "hot", "never"]);
  assert.match(picked[0].reasons.join(" "), /NDA waiting for the team/);
  assert.match(attention(quiet, s, NOW).reasons.join(" "), /No contact for 10 days/);
});

test("readiness checklist splits Ready to Market and Ready for Diligence", () => {
  const f: ReadinessFacts = {
    visibility: "PRIVATE", hasSummary: true,
    economics: { totalCapex: true, powerStatus: true, monthsToPower: true, codDate: false, fundingNeeded: true },
    valueScore: 72, ndaUrl: true, teaserSaved: true,
    screening: { status: "READY", decision: "ADVANCE", openQuestions: 3 },
    folders: [{ name: "01 Corporate & Sponsor", files: 2 }, { name: "03 Power & Interconnection", files: 1 }, { name: "08 Marketing & Teaser", files: 1 }],
    sprint: { stage: "LISTED", done: 1, total: 4 },
  };
  const items = readinessChecklist(f);
  assert.equal(items.find((i) => i.label === "Key economics filled in")?.detail, "Missing: COD date");
  assert.equal(gateScore(items, "MARKET"), Math.round((100 * 6) / 7));
  const dil = items.filter((i) => i.gate === "DILIGENCE");
  assert.equal(dil.filter((i) => i.ok).length, 2); // corporate + power folders
  assert.equal(dil.find((i) => i.label.startsWith("Current sprint"))?.ok, false);
});
