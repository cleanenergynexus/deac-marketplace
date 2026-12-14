// Moves the old master NDA flag (Investor.ndaSigned) to its signed date (Investor.ndaSignedAt): the master NDA
// e-signature's date when there is one, else the record's last update. Only fills investors with no date yet, so
// it's safe to run again (it runs on every build). The flag is left alone so the deployment still serving during the
// build keeps master NDA access; taking a master NDA off clears both (lib/nda.ts masterNdaChange).
// Fails the build on error: the new code reads only ndaSignedAt, so skipping this would close master NDA access.
import { PrismaClient } from "@prisma/client";

async function main() {
  const db = new PrismaClient();
  try {
    const investors = await db.investor.findMany({ where: { ndaSigned: true, ndaSignedAt: null }, select: { id: true, updatedAt: true } });
    for (const i of investors) {
      const signed = await db.signatureRequest.findFirst({ where: { investorId: i.id, kind: "NDA", status: "SIGNED", projectId: null, isTemplate: false }, orderBy: { signedAt: "desc" }, select: { signedAt: true } });
      await db.investor.update({ where: { id: i.id }, data: { ndaSignedAt: signed?.signedAt ?? i.updatedAt } });
    }
    console.log(`[backfill-nda-dates] ${investors.length} master NDA${investors.length === 1 ? "" : "s"} moved to signed dates`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
