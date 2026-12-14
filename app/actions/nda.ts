"use server";
// The team's renewal date on a signed NDA (lib/nda.ts). Blank sets it back to NDA_TERM_YEARS after signing.
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { parseNdaRef } from "@/lib/nda";
import { setNdaExpiry } from "@/lib/nda-db";

export async function saveNdaExpiry(_: unknown, f: FormData): Promise<{ error?: string; ok?: boolean }> {
  const admin = await requireAdmin();
  const ref = parseNdaRef(f.get("ref"));
  if (!ref) return { error: "Unknown NDA." };
  const res = await setNdaExpiry(ref, f.get("expiresAt"), admin.name);
  if (res.error) return res;
  revalidatePath("/admin/lois");
  revalidatePath("/admin");
  return { ok: true };
}
