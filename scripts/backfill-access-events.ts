// Fills Access Requests → History for investor logins created before AccessEvent existed, from their CRM timeline:
// the application or invite, then every membership stage change that approved or declined the login.
// Only touches logins with no AccessEvent yet, so it's safe to run again; it runs on every build.
import { PrismaClient } from "@prisma/client";
import { nextLogin, type AccessEventKind, type InvestorLogin } from "../lib/login";

async function main() {
  const db = new PrismaClient();
  let filled = 0;
  try {
    const users = await db.user.findMany({ where: { role: "INVESTOR", investorId: { not: null }, accessEvents: { none: {} } }, select: { id: true, name: true, createdAt: true, investorId: true } });
    for (const u of users) {
      const timeline = await db.activity.findMany({ where: { investorId: u.investorId, kind: { in: ["SYSTEM", "STAGE"] } }, orderBy: { createdAt: "asc" }, select: { kind: true, body: true, by: true, createdAt: true } });
      const invite = timeline.find((a) => a.kind === "SYSTEM" && a.body.startsWith("Invited to the marketplace"));
      const events: { kind: AccessEventKind; by: string | null; createdAt: Date }[] = [];
      let status: InvestorLogin | null = null;
      const add = (kind: AccessEventKind, by: string | null, createdAt: Date) => {
        const to = nextLogin(status, kind);
        if (!to || to === status) return;
        status = to;
        events.push({ kind, by, createdAt });
      };
      add(invite ? "INVITED" : "APPLIED", invite ? invite.by : u.name, invite?.createdAt ?? u.createdAt);
      for (const a of timeline) {
        if (a.kind !== "STAGE" || a.createdAt < u.createdAt) continue;
        const stage = /Stage → (\w+)/.exec(a.body)?.[1];
        if (stage === "APPROVED" || stage === "ACTIVE") add("APPROVED", a.by, a.createdAt);
        else if (stage === "DECLINED") add("DECLINED", a.by, a.createdAt);
      }
      await db.accessEvent.createMany({ data: events.map((e) => ({ userId: u.id, ...e })) });
      filled++;
    }
    console.log(`Access history: ${filled} investor login${filled === 1 ? "" : "s"} filled in.`);
  } finally {
    await db.$disconnect();
  }
}

// Never fail a deploy over this; History just starts later for those logins.
main().catch((e) => console.warn("Access history backfill skipped:", e instanceof Error ? e.message : e));
