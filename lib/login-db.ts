import "server-only";
// The only writers of an investor's login status (state machine in lib/login.ts). Each move is a guarded
// compare-and-set plus its AccessEvent in one transaction, so a double click, two team members, or a resubmit racing
// an approval can't skip a step or leave a decision out of the history.
import type { Prisma } from "@prisma/client";
import { db } from "./db";
import { nextLogin, parseLogin, loginLabel, eventLabel, type AccessEventKind, type InvestorLogin } from "./login";

export type AccessMeta = { note?: string | null; projectId?: string | null; by?: string | null; byId?: string | null };
export type Moved = { ok: true; from: InvestorLogin; to: InvestorLogin } | { ok: false; error: string };

/** Moves an existing investor login. `data` is written in the same update (e.g. a new invite token). */
export async function moveInvestorLogin(userId: string, kind: AccessEventKind, meta: AccessMeta = {}, data: Prisma.UserUpdateManyMutationInput = {}): Promise<Moved> {
  const u = await db.user.findUnique({ where: { id: userId }, select: { role: true, status: true } });
  if (!u || u.role !== "INVESTOR") return { ok: false, error: "That investor login no longer exists." };
  const from = parseLogin(u.status);
  const to = nextLogin(from, kind);
  if (!to) return { ok: false, error: `Can't do "${eventLabel(kind)}" while the login is ${loginLabel(from).toLowerCase()}.` };
  return db.$transaction(async (tx) => {
    const { count } = await tx.user.updateMany({ where: { id: userId, status: from }, data: { ...data, status: to } });
    if (!count) return { ok: false as const, error: "Someone changed this login a moment ago. Reload and try again." };
    await tx.accessEvent.create({ data: { userId, kind, ...meta } });
    return { ok: true as const, from, to };
  });
}

/** Creates an investor login (website application or direct invite) together with its first AccessEvent. */
export async function createInvestorLogin(kind: "APPLIED" | "INVITED", user: Omit<Prisma.UserUncheckedCreateInput, "role" | "status">, meta: AccessMeta = {}) {
  const status = nextLogin(null, kind);
  if (!status) throw new Error(`${kind} can't create a login`);
  return db.$transaction(async (tx) => {
    const created = await tx.user.create({ data: { ...user, role: "INVESTOR", status } });
    await tx.accessEvent.create({ data: { userId: created.id, kind, ...meta } });
    return created;
  });
}

/** What the team last asked an investor on hold, shown to them on /pending. */
export async function openInfoRequest(userId: string) {
  return db.accessEvent.findFirst({ where: { userId, kind: "INFO_REQUESTED" }, orderBy: { createdAt: "desc" } });
}
