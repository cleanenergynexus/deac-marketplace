// An investor's marketplace login (User.status for role INVESTOR) as one state machine. Every writer goes through
// moveInvestorLogin / createInvestorLogin in lib/login-db.ts, which applies nextLogin and records an AccessEvent,
// so Admin → Access Requests → History is the full log of who decided what and when.
//
//   from                                event            to               writer
//   (no login)                          APPLIED          PENDING          applyForAccess (app/actions/public.ts)
//   (no login) | APPROVED               INVITED          APPROVED         inviteInvestor (app/actions/invites.ts)
//   PENDING | INFO_REQUESTED | REJECTED APPROVED         APPROVED         setInvestorStage (app/actions/admin.ts)
//   PENDING | INFO_REQUESTED | APPROVED DECLINED         REJECTED         setInvestorStage
//   any login                           INFO_REQUESTED   INFO_REQUESTED   requestInvestorInfo (app/actions/login.ts); again = a follow-up ask
//   INFO_REQUESTED                      RESUBMITTED      PENDING          resubmitInvestorInfo (app/actions/login.ts)
//
// Only APPROVED opens the marketplace (lib/auth.ts requireMember). INFO_REQUESTED is the hold: the investor sees what
// the team asked for on /pending and can answer there, which puts them back in the Access Requests queue.
// Referral agents also use User.status (APPROVED | SUSPENDED, lib/agents.ts); this machine is for investors only.
import { assertNever } from "./tasks";

export const INVESTOR_LOGINS = ["PENDING", "INFO_REQUESTED", "APPROVED", "REJECTED"] as const;
export type InvestorLogin = (typeof INVESTOR_LOGINS)[number];

export const ACCESS_EVENTS = ["APPLIED", "INVITED", "APPROVED", "DECLINED", "INFO_REQUESTED", "RESUBMITTED"] as const;
export type AccessEventKind = (typeof ACCESS_EVENTS)[number];

/** Trust boundary: User.status is a plain string column. */
export function parseLogin(status: string): InvestorLogin {
  if ((INVESTOR_LOGINS as readonly string[]).includes(status)) return status as InvestorLogin;
  throw new Error(`Unknown investor login status "${status}"`);
}

export const isAccessEvent = (v: string): v is AccessEventKind => (ACCESS_EVENTS as readonly string[]).includes(v);

/** The login after `event`, or null when the event isn't allowed from `from` (null = no login yet). */
export function nextLogin(from: InvestorLogin | null, event: AccessEventKind): InvestorLogin | null {
  switch (event) {
    case "APPLIED":
      return from === null ? "PENDING" : null;
    case "INVITED":
      return from === null || from === "APPROVED" ? "APPROVED" : null;
    case "APPROVED":
      return from === "PENDING" || from === "INFO_REQUESTED" || from === "REJECTED" ? "APPROVED" : null;
    case "DECLINED":
      return from === "PENDING" || from === "INFO_REQUESTED" || from === "APPROVED" ? "REJECTED" : null;
    case "INFO_REQUESTED":
      return from === null ? null : "INFO_REQUESTED";
    case "RESUBMITTED":
      return from === "INFO_REQUESTED" ? "PENDING" : null;
    default:
      return assertNever(event);
  }
}

export function loginLabel(s: InvestorLogin): string {
  switch (s) {
    case "PENDING": return "Waiting for review";
    case "INFO_REQUESTED": return "Info requested";
    case "APPROVED": return "Approved";
    case "REJECTED": return "Declined";
    default: return assertNever(s);
  }
}

export function loginTone(s: InvestorLogin): "amber" | "blue" | "green" | "red" {
  switch (s) {
    case "PENDING": return "amber";
    case "INFO_REQUESTED": return "blue";
    case "APPROVED": return "green";
    case "REJECTED": return "red";
    default: return assertNever(s);
  }
}

export function eventLabel(k: AccessEventKind): string {
  switch (k) {
    case "APPLIED": return "Applied on the website";
    case "INVITED": return "Invited by the team";
    case "APPROVED": return "Approved";
    case "DECLINED": return "Declined";
    case "INFO_REQUESTED": return "More information requested";
    case "RESUBMITTED": return "Sent the requested information";
    default: return assertNever(k);
  }
}

/** Starting text for the Request info box, so the team only has to adjust it. */
export const DEFAULT_INFO_REQUEST =
  "To verify who you are before we open confidential project details, please send us:\n" +
  "• your full name, title and the firm you represent\n" +
  "• your firm's website and your LinkedIn profile\n" +
  "• the investor or fund you're acting for, if not your own firm";
