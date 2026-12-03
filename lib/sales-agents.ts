// AI Sales Team: a Sales Manager agent that watches the investor pipeline and hands work to three sub-agents.
// Pure helpers only (no database, no network): agent catalogue, run/action state machines, settings, triage, readiness
// checklist, and the prompts and JSON schemas Claude answers in. Database work is in lib/sales-agents-db.ts, Claude
// calls in lib/sales-agents-run.ts.
//
// Safety property: an agent never sends email. Emails become Gmail DRAFTS in a team member's own mailbox
// (lib/gmail-db.ts createDraft); a person reads and sends them from Gmail. Moving a tile on the Investor CRM board
// (which can open listing access) always waits for a person's Approve.
// Liveness: every run ends DONE or FAILED (a run left RUNNING past RUN_STALE_MS reads as FAILED); every action ends
// DONE or REJECTED, or sits FAILED with Retry / Reject on the dashboard (an EXECUTING row past ACTION_STALE_MS reads FAILED).

import { assertNever } from "./tasks";

// ---------- Agents ----------

export const AGENTS = [
  { value: "SALES_MANAGER", name: "Sales Manager", icon: "🧭", role: "Reviews the investor pipeline, decides who needs attention and what should happen next, and hands work to the other agents." },
  { value: "INVESTOR_INTEL", name: "Investor Intelligence", icon: "🔎", role: "Builds a brief on an investor from the CRM, their emails, notes and platform activity (optionally the web): mandate fit, signals, concerns." },
  { value: "SCHEDULER", name: "Scheduler", icon: "📅", role: "Keeps follow-ups on pace: drafts the next email in your Gmail (with your booking link) and proposes follow-up tasks." },
  { value: "READINESS", name: "Project Readiness", icon: "✅", role: "Tracks a listing's due diligence: data room, screening, valuation and sprint progress, and whether it is ready to market and ready for diligence." },
] as const;
export type AgentKind = (typeof AGENTS)[number]["value"];
export const isAgentKind = (v: unknown): v is AgentKind => AGENTS.some((a) => a.value === v);
export const agentInfo = (v: AgentKind) => AGENTS.find((a) => a.value === v)!;

// ---------- Runs: RUNNING → DONE | FAILED ----------
//
// | from    | event                 | to      | writer (lib/sales-agents-db.ts) |
// | (none)  | start                 | RUNNING | startRun                        |
// | RUNNING | agent finished        | DONE    | finishRun                       |
// | RUNNING | error                 | FAILED  | failRun                         |
// | RUNNING | no word for 15 min    | FAILED  | read side: effectiveRunStatus (the function was killed; nothing to repair) |

export const RUN_STATUSES = ["RUNNING", "DONE", "FAILED"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const RUN_TRIGGERS = ["MANUAL", "NIGHTLY", "DELEGATED"] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];
export const TRIGGER_LABEL: Record<RunTrigger, string> = { MANUAL: "Run by hand", NIGHTLY: "Nightly", DELEGATED: "Sales Manager" };

/** Vercel stops a function after 300 s; a run still RUNNING well after that was killed. */
export const RUN_STALE_MS = 15 * 60 * 1000;
export function effectiveRunStatus(status: string, startedAt: Date | string, now = Date.now()): RunStatus {
  const s = (RUN_STATUSES as readonly string[]).includes(status) ? (status as RunStatus) : "FAILED";
  return s === "RUNNING" && now - new Date(startedAt).getTime() > RUN_STALE_MS ? "FAILED" : s;
}

// ---------- Actions: what an agent wants done ----------
//
// | from               | event                        | to        | guard                                  |
// | (none)             | agent proposes               | PROPOSED  | no open twin, no twin decided in cooldown (proposalBlocked) |
// | PROPOSED, FAILED   | Approve / auto (drafts)      | EXECUTING | compare-and-set on status (one click wins) |
// | EXECUTING          | Gmail / database succeeded   | DONE      |                                        |
// | EXECUTING          | error                        | FAILED    |                                        |
// | PROPOSED, FAILED   | Reject                       | REJECTED  | compare-and-set                        |
// | EXECUTING > 5 min  | (function killed)            | FAILED    | read side: effectiveActionStatus       |
// Writers: proposeAction / executeAction / rejectAction in lib/sales-agents-db.ts.

export const ACTION_STATUSES = ["PROPOSED", "EXECUTING", "DONE", "FAILED", "REJECTED"] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];
export const ACTION_STALE_MS = 5 * 60 * 1000;
export function effectiveActionStatus(status: string, updatedAt: Date | string, now = Date.now()): ActionStatus {
  const s = (ACTION_STATUSES as readonly string[]).includes(status) ? (status as ActionStatus) : "FAILED";
  return s === "EXECUTING" && now - new Date(updatedAt).getTime() > ACTION_STALE_MS ? "FAILED" : s;
}
/** States a person can Approve (or Retry) / Reject from. */
export const DECIDABLE: readonly ActionStatus[] = ["PROPOSED", "FAILED"];
export const isDecidable = (s: ActionStatus) => DECIDABLE.includes(s);

export type Recipient = { kind: "INVESTOR"; id: string } | { kind: "CONTACT"; id: string };

export type ActionPayload =
  | {
      kind: "DRAFT_EMAIL";
      senderId: string; // the team member whose Gmail gets the draft
      to: string;
      toName: string | null;
      cc: string[];
      subject: string;
      body: string;
      recipient: Recipient;
      threadId: string | null; // Gmail thread to reply in (same mailbox)
      inReplyTo: string | null; // Message-ID of the email being answered
    }
  | { kind: "CREATE_TASK"; subject: string; body: string; dueInDays: number | null; assigneeId: string | null; investorId: string | null; contactId: string | null; developerId: string | null; projectId: string | null }
  | { kind: "MOVE_STAGE"; interestId: string; fromStage: string; toStage: string; toLabel: string };
export type ActionKind = ActionPayload["kind"];
export const ACTION_KINDS: readonly ActionKind[] = ["DRAFT_EMAIL", "CREATE_TASK", "MOVE_STAGE"];
export const ACTION_LABEL: Record<ActionKind, string> = { DRAFT_EMAIL: "Gmail draft", CREATE_TASK: "Task", MOVE_STAGE: "Move on board" };

/** Reads a stored payload back, or null when it is not one of ours (never trusted blindly: it came from Claude via us). */
export function parsePayload(json: string): ActionPayload | null {
  let p: unknown;
  try { p = JSON.parse(json); } catch { return null; }
  const o = p as Record<string, unknown>;
  if (!o || typeof o !== "object") return null;
  const str = (k: string) => typeof o[k] === "string" ? (o[k] as string) : null;
  switch (o.kind as ActionKind) {
    case "DRAFT_EMAIL": {
      const r = o.recipient as Recipient | undefined;
      if (!str("senderId") || !str("to") || !str("subject") || str("body") == null || !r || (r.kind !== "INVESTOR" && r.kind !== "CONTACT") || typeof r.id !== "string") return null;
      return { kind: "DRAFT_EMAIL", senderId: str("senderId")!, to: str("to")!, toName: str("toName"), cc: Array.isArray(o.cc) ? o.cc.filter((x): x is string => typeof x === "string") : [], subject: str("subject")!, body: str("body")!, recipient: { kind: r.kind, id: r.id }, threadId: str("threadId"), inReplyTo: str("inReplyTo") };
    }
    case "CREATE_TASK":
      if (!str("subject")) return null;
      return { kind: "CREATE_TASK", subject: str("subject")!, body: str("body") ?? "", dueInDays: typeof o.dueInDays === "number" ? o.dueInDays : null, assigneeId: str("assigneeId"), investorId: str("investorId"), contactId: str("contactId"), developerId: str("developerId"), projectId: str("projectId") };
    case "MOVE_STAGE":
      if (!str("interestId") || !str("toStage") || !str("fromStage")) return null;
      return { kind: "MOVE_STAGE", interestId: str("interestId")!, fromStage: str("fromStage")!, toStage: str("toStage")!, toLabel: str("toLabel") ?? str("toStage")! };
    default:
      return null;
  }
}

/** Does this action run without a person's Approve, under the current settings? Board moves never do. */
export function runsWithoutApproval(kind: ActionKind, s: AgentSettings): boolean {
  switch (kind) {
    case "DRAFT_EMAIL": return s.autoDrafts;
    case "CREATE_TASK": return s.autoTasks;
    case "MOVE_STAGE": return false;
    default: return assertNever(kind);
  }
}

/**
 * Agents run every night, so the same suggestion would come back daily. A new proposal waits while an identical one
 * (same dedupe key) is open, and for `cooldownDays` after a person approved or rejected it.
 */
export function proposalBlocked(twins: { status: string; updatedAt: Date }[], cooldownDays: number, now = Date.now()): boolean {
  return twins.some((t) => {
    const s = effectiveActionStatus(t.status, t.updatedAt, now);
    if (s === "PROPOSED" || s === "EXECUTING" || s === "FAILED") return true;
    return now - t.updatedAt.getTime() < cooldownDays * 86_400_000;
  });
}

export const dedupeKey = (agent: AgentKind, kind: ActionKind, investorId: string | null, projectId: string | null, extra = "") =>
  [agent, kind, investorId ?? "-", projectId ?? "-", extra].join(":");

// ---------- Settings ----------

export type AgentSettings = {
  ownerId: string | null; // whose Gmail gets the drafts and who gets the tasks on nightly runs (manual runs: whoever runs)
  nightly: boolean; // Sales Manager reviews the pipeline every morning (vercel.json cron)
  autoDrafts: boolean; // create Gmail drafts straight away (they are never sent by the app)
  autoTasks: boolean; // create follow-up tasks without asking
  staleDays: number; // follow up when nobody touched an investor-listing for this many days
  maxInvestors: number; // tiles the Sales Manager works per run (each costs Claude calls)
  briefDays: number; // refresh an Investor Intelligence brief when it is older than this
  webResearch: boolean; // Investor Intelligence searches the web too
  cooldownDays: number; // don't repeat a suggestion a person already decided on for this many days
};
export const DEFAULT_SETTINGS: AgentSettings = { ownerId: null, nightly: true, autoDrafts: true, autoTasks: false, staleDays: 7, maxInvestors: 5, briefDays: 30, webResearch: false, cooldownDays: 7 };

const clampInt = (v: unknown, lo: number, hi: number, d: number) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
export function normalizeSettings(raw: unknown): AgentSettings {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const b = (k: keyof AgentSettings) => (typeof o[k] === "boolean" ? (o[k] as boolean) : (DEFAULT_SETTINGS[k] as boolean));
  return {
    ownerId: typeof o.ownerId === "string" && o.ownerId ? o.ownerId : null,
    nightly: b("nightly"),
    autoDrafts: b("autoDrafts"),
    autoTasks: b("autoTasks"),
    webResearch: b("webResearch"),
    staleDays: clampInt(o.staleDays, 1, 90, DEFAULT_SETTINGS.staleDays),
    maxInvestors: clampInt(o.maxInvestors, 1, 10, DEFAULT_SETTINGS.maxInvestors),
    briefDays: clampInt(o.briefDays, 1, 365, DEFAULT_SETTINGS.briefDays),
    cooldownDays: clampInt(o.cooldownDays, 1, 60, DEFAULT_SETTINGS.cooldownDays),
  };
}
export function parseSettings(json: string | null | undefined): AgentSettings {
  try { return normalizeSettings(json ? JSON.parse(json) : {}); } catch { return DEFAULT_SETTINGS; }
}

// ---------- Triage: which investor-listing tiles need the Sales Manager ----------

export type PipelineRow = {
  interestId: string;
  investorId: string;
  investorName: string;
  firm: string | null;
  investorType: string | null;
  projectId: string;
  projectCode: string;
  projectTitle: string;
  dealType: string;
  stage: string;
  stageLabel: string;
  nextStage: { value: string; label: string } | null;
  stageSince: Date; // last time the tile moved
  lastTouch: Date | null; // last note, call, email, meeting or task on the investor
  openTasks: number;
  overdueTasks: number;
  pendingReview: string[]; // "NDA", "LOI", "Diligence" waiting for the team
  views7d: number; // listing pages the investor opened in the last 7 days
  downloads7d: number;
  favorite: boolean;
};

export type Attention = { score: number; reasons: string[] };
const DAY = 86_400_000;
const days = (from: Date, now: number) => Math.floor((now - from.getTime()) / DAY);

/** Why a tile needs attention, highest score first. Zero means leave it alone today. */
export function attention(r: PipelineRow, s: AgentSettings, now = Date.now()): Attention {
  const reasons: string[] = [];
  let score = 0;
  if (r.pendingReview.length) { score += 40; reasons.push(`${r.pendingReview.join(", ")} waiting for the team`); }
  if (r.overdueTasks) { score += 30; reasons.push(`${r.overdueTasks} overdue task${r.overdueTasks === 1 ? "" : "s"}`); }
  const quiet = r.lastTouch ? days(r.lastTouch, now) : null;
  const engaged = r.views7d + r.downloads7d * 3 >= 3;
  if (engaged && (quiet == null || quiet >= 2)) { score += 35; reasons.push(`Active on the listing (${r.views7d} view${r.views7d === 1 ? "" : "s"}${r.downloads7d ? `, ${r.downloads7d} download${r.downloads7d === 1 ? "" : "s"}` : ""} this week)`); }
  if (quiet == null) { score += 20; reasons.push("Never contacted"); }
  else if (quiet >= s.staleDays) { score += Math.min(30, 10 + quiet - s.staleDays); reasons.push(`No contact for ${quiet} days`); }
  const stuck = days(r.stageSince, now);
  if (stuck >= s.staleDays * 3) { score += 10; reasons.push(`In ${r.stageLabel} for ${stuck} days`); }
  if (r.favorite && score > 0) { score += 5; reasons.push("Starred the listing"); }
  if (!r.openTasks && score > 0 && !r.pendingReview.length) score += 5; // nothing scheduled
  return { score, reasons };
}

/** Tiles that need attention, most urgent first, at most `limit`. */
export function triage(rows: PipelineRow[], s: AgentSettings, limit: number, now = Date.now()) {
  return rows
    .map((row) => ({ row, ...attention(row, s, now) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.row.investorName.localeCompare(b.row.investorName))
    .slice(0, limit);
}

export function pipelineDigest(items: { row: PipelineRow; reasons: string[] }[], now = Date.now()): string {
  return items.map(({ row: r, reasons }, i) => [
    `#${i + 1} tile ${r.interestId}`,
    `Investor: ${r.investorName}${r.firm ? ` (${r.firm})` : ""}${r.investorType ? `, ${r.investorType}` : ""}`,
    `Listing: ${r.projectCode} ${r.projectTitle} (${r.dealType.toLowerCase()})`,
    `Board column: ${r.stageLabel} for ${days(r.stageSince, now)} days. Next column: ${r.nextStage ? `${r.nextStage.label} [${r.nextStage.value}]` : "none"}`,
    `Last contact: ${r.lastTouch ? `${days(r.lastTouch, now)} days ago` : "never"}. Open tasks: ${r.openTasks} (${r.overdueTasks} overdue). Waiting for team review: ${r.pendingReview.join(", ") || "nothing"}`,
    `Platform this week: ${r.views7d} listing views, ${r.downloads7d} downloads${r.favorite ? ", starred" : ""}`,
    `Why it was picked: ${reasons.join("; ")}`,
  ].join("\n")).join("\n\n");
}

// ---------- Readiness checklist (Project Readiness agent) ----------

export type ReadinessFacts = {
  visibility: string;
  hasSummary: boolean;
  economics: { totalCapex: boolean; powerStatus: boolean; monthsToPower: boolean; codDate: boolean; fundingNeeded: boolean };
  valueScore: number | null;
  ndaUrl: boolean;
  teaserSaved: boolean;
  screening: { status: string; decision: string; openQuestions: number } | null;
  folders: { name: string; files: number }[]; // top-level data room folders and the files under each (any depth)
  sprint: { stage: string; done: number; total: number } | null;
};
export type Gate = "MARKET" | "DILIGENCE";
export const GATE_LABEL: Record<Gate, string> = { MARKET: "Ready to Market", DILIGENCE: "Ready for Diligence" };
export type CheckItem = { gate: Gate; label: string; ok: boolean; detail?: string };

/** Data room folders a diligence-ready listing must have documents in (matched by name, numbering ignored). */
export const DILIGENCE_FOLDERS = [
  { label: "Corporate & sponsor", match: /corporate|sponsor/i },
  { label: "Site & real estate", match: /site|real estate/i },
  { label: "Power & interconnection", match: /power|interconnect/i },
  { label: "Permitting & environmental", match: /permit|environment/i },
  { label: "Engineering & construction", match: /engineer|construct/i },
  { label: "Financial model & economics", match: /financ|econom/i },
  { label: "Legal & contracts", match: /legal|contract/i },
];

export function readinessChecklist(f: ReadinessFacts): CheckItem[] {
  const e = f.economics;
  const missingEcon = [!e.fundingNeeded && "funding needed", !e.totalCapex && "total capex", !e.powerStatus && "power status", !e.monthsToPower && "months to power", !e.codDate && "COD date"].filter(Boolean);
  const items: CheckItem[] = [
    { gate: "MARKET", label: "Summary written", ok: f.hasSummary },
    { gate: "MARKET", label: "Key economics filled in", ok: !missingEcon.length, detail: missingEcon.length ? `Missing: ${missingEcon.join(", ")}` : undefined },
    { gate: "MARKET", label: "Valuation scored", ok: f.valueScore != null, detail: f.valueScore != null ? `Score ${f.valueScore}` : "Run the Valuation Calculator" },
    { gate: "MARKET", label: "Teaser saved to the data room", ok: f.teaserSaved },
    { gate: "MARKET", label: "Project NDA link set", ok: f.ndaUrl },
    { gate: "MARKET", label: "Screening done with an Advance decision", ok: f.screening?.decision === "ADVANCE", detail: !f.screening ? "Not screened" : f.screening.decision ? `Decision: ${f.screening.decision.toLowerCase()}` : `Screening ${f.screening.status.toLowerCase()}, no decision yet` },
    { gate: "MARKET", label: "Listed for investors (not a draft)", ok: f.visibility !== "DRAFT", detail: f.visibility },
  ];
  for (const d of DILIGENCE_FOLDERS) {
    const n = f.folders.filter((x) => d.match.test(x.name)).reduce((s, x) => s + x.files, 0);
    items.push({ gate: "DILIGENCE", label: `${d.label} documents`, ok: n > 0, detail: `${n} file${n === 1 ? "" : "s"}` });
  }
  items.push({ gate: "DILIGENCE", label: "Screening questions answered", ok: !!f.screening && f.screening.openQuestions === 0, detail: f.screening ? `${f.screening.openQuestions} open` : "Not screened" });
  if (f.sprint) items.push({ gate: "DILIGENCE", label: `Current sprint (${f.sprint.stage}) on track`, ok: f.sprint.total > 0 && f.sprint.done / f.sprint.total >= 0.5, detail: `${f.sprint.done}/${f.sprint.total} tasks done` });
  return items;
}

export function gateScore(items: CheckItem[], gate: Gate) {
  const g = items.filter((i) => i.gate === gate);
  return g.length ? Math.round((100 * g.filter((i) => i.ok).length) / g.length) : 0;
}

// ---------- What Claude answers (structured outputs) ----------
// Structured outputs: every object needs additionalProperties: false and every property listed in `required`;
// "" / [] stand for "nothing" so the schemas stay free of nullable unions.

const obj = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, properties, required: Object.keys(properties) });
const str = { type: "string" };
const strs = { type: "array", items: str };
const enm = (values: readonly string[]) => ({ type: "string", enum: values });

export const MANAGER_SCHEMA = obj({
  summary: str,
  decisions: {
    type: "array",
    items: obj({
      tile: str, // interest id from the digest
      priority: enm(["HIGH", "MEDIUM", "LOW"]),
      assessment: str,
      nextStep: str,
      followUp: { type: "boolean" }, // hand to the Scheduler (draft the next email, follow-up task)
      emailGoal: str,
      research: { type: "boolean" }, // hand to Investor Intelligence
      moveTo: str, // board column value to move to, or ""
      moveReason: str,
    }),
  },
});
export type ManagerDecision = { tile: string; priority: "HIGH" | "MEDIUM" | "LOW"; assessment: string; nextStep: string; followUp: boolean; emailGoal: string; research: boolean; moveTo: string; moveReason: string };
export type ManagerOutput = { summary: string; decisions: ManagerDecision[] };

export const INTEL_SCHEMA = obj({
  summary: str,
  profile: str,
  engagement: enm(["HOT", "WARM", "COLD"]),
  engagementWhy: str,
  mandateFit: { type: "array", items: obj({ listing: str, fit: enm(["HIGH", "MEDIUM", "LOW"]), why: str }) },
  buyingSignals: strs,
  concerns: strs,
  openQuestions: strs,
  nextBestAction: str,
});
export type IntelOutput = { summary: string; profile: string; engagement: "HOT" | "WARM" | "COLD"; engagementWhy: string; mandateFit: { listing: string; fit: "HIGH" | "MEDIUM" | "LOW"; why: string }[]; buyingSignals: string[]; concerns: string[]; openQuestions: string[]; nextBestAction: string };

export const SCHEDULER_SCHEMA = obj({
  summary: str,
  needsEmail: { type: "boolean" },
  replyInThread: { type: "boolean" },
  subject: str,
  body: str,
  needsTask: { type: "boolean" },
  taskTitle: str,
  taskDetails: str,
  taskDueInDays: { type: "integer" },
  meeting: obj({ propose: { type: "boolean" }, purpose: str, minutes: { type: "integer" } }),
});
export type SchedulerOutput = { summary: string; needsEmail: boolean; replyInThread: boolean; subject: string; body: string; needsTask: boolean; taskTitle: string; taskDetails: string; taskDueInDays: number; meeting: { propose: boolean; purpose: string; minutes: number } };

export const READINESS_SCHEMA = obj({
  summary: str,
  market: enm(["READY", "NEARLY", "NOT_READY"]),
  diligence: enm(["READY", "NEARLY", "NOT_READY"]),
  gaps: { type: "array", items: obj({ area: str, issue: str, fix: str, owner: enm(["DEAC", "SPONSOR"]), priority: enm(["HIGH", "MEDIUM", "LOW"]) }) },
  likelyInvestorQuestions: strs,
  sponsorEmail: obj({ needed: { type: "boolean" }, subject: str, body: str }),
});
export type Verdict = "READY" | "NEARLY" | "NOT_READY";
export const VERDICT_LABEL: Record<Verdict, string> = { READY: "Ready", NEARLY: "Nearly Ready", NOT_READY: "Not Ready" };
export type ReadinessGap = { area: string; issue: string; fix: string; owner: "DEAC" | "SPONSOR"; priority: "HIGH" | "MEDIUM" | "LOW" };
export type ReadinessOutput = { summary: string; market: Verdict; diligence: Verdict; gaps: ReadinessGap[]; likelyInvestorQuestions: string[]; sponsorEmail: { needed: boolean; subject: string; body: string }; checklist?: CheckItem[]; scores?: Record<Gate, number> };

const ABOUT_DEAC = "DEAC (deacna.com) runs a curated, private marketplace that connects data center development opportunities (powered land, leases, financings and sales) with qualified investors. The team markets listings, runs NDAs and letters of interest, opens data rooms, and guides investors to close.";

export const MANAGER_SYSTEM = `You are the Sales Manager agent for DEAC. ${ABOUT_DEAC}
You review the investor pipeline: one tile per investor per listing, sitting in a board column. You decide what should happen next for each tile, so investors keep moving toward a close without anyone being chased too hard.
- Recommend a board move only when the facts show the step already happened (e.g. teaser sent, NDA signed). Never move a tile backwards, never into Closed. Use the column value given in brackets. A person approves every move.
- Ask for a follow-up (followUp) when the investor is waiting on DEAC, has gone quiet past the follow-up window, or is active on the listing and nobody has reached out. Say what the email should achieve in emailGoal, one sentence.
- Ask for research when the team has little on the investor or their mandate fit is unclear.
- Be brief and concrete. One decision per tile in the digest, using the tile id exactly.`;

export const INTEL_SYSTEM = `You are the Investor Intelligence agent for DEAC. ${ABOUT_DEAC}
Write a working brief on one investor for the deal team: who they are, what they buy, how engaged they are, which DEAC listings fit, and what to ask next. Base every claim on the material provided. Mark anything from the web as such. If the material is thin, say so rather than guessing.`;

export const SCHEDULER_SYSTEM = `You are the Scheduler agent for DEAC. ${ABOUT_DEAC}
You keep investor conversations on pace. You write the next email for a DEAC team member to review and send from their own Gmail (it is saved as a draft, never sent by you), and you propose a follow-up task.
Email rules: plain text, short (under 150 words), warm and direct, no hype, no attachments promised that do not exist, no confidential numbers beyond what the investor already has access to. Write as the sender in the first person. End before the signature: do not sign off with a name (the sender's signature is added). When a meeting helps, ask for a call and include the booking link if one is given; otherwise offer two or three time windows in general terms. If an email is not warranted now, set needsEmail false.`;

export const READINESS_SYSTEM = `You are the Project Readiness agent for DEAC. ${ABOUT_DEAC}
You judge whether a listing is ready to market to investors (teaser, economics, valuation, screening) and ready for investor due diligence (a complete, organized data room and answered screening questions). Use the checklist, which the app computed, as ground truth, and add judgement from the screening, red flags and file names. List the gaps that matter most first, who must fix each (DEAC or the SPONSOR), and the questions investors will likely ask. When the sponsor must provide documents, write a short plain-text email to the sponsor asking for them (no sign-off name).`;

export const PRIORITY_TONE = { HIGH: "red", MEDIUM: "amber", LOW: "slate" } as const;
export const ENGAGEMENT_TONE = { HOT: "red", WARM: "amber", COLD: "blue" } as const;
export const VERDICT_TONE = { READY: "green", NEARLY: "amber", NOT_READY: "red" } as const;
