import { NextResponse } from "next/server";
import { getAgentSettings, runInProgress } from "@/lib/sales-agents-db";
import { launchAgent } from "@/lib/sales-agents-run";
import { importerEnabled } from "@/lib/extract";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Vercel Cron (vercel.json, after the morning Gmail sync): the Sales Manager reviews the pipeline when Settings → Nightly is on. */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!importerEnabled()) return NextResponse.json({ skipped: "ANTHROPIC_API_KEY is not set" });
  const s = await getAgentSettings();
  if (!s.nightly) return NextResponse.json({ skipped: "nightly runs are off" });
  if (await runInProgress("SALES_MANAGER", {})) return NextResponse.json({ skipped: "already running" });
  try {
    const { runId, work } = await launchAgent({ agent: "SALES_MANAGER", trigger: "NIGHTLY", actorId: null, requestedBy: "Nightly" });
    await work();
    return NextResponse.json({ runId });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
