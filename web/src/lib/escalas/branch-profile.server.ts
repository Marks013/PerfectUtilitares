import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { branchProfileOf, branchProfileSchema, legacyBranchProfile, type BranchProfile } from "./branch-profile";
import { applyLocalHolidayCalendar } from "./calendar";
export { keepBranchProfile } from "./branch-profile";
import { canonicalBranchCode } from "./branch-code";
import { requireMunicipalHolidayAdministrator } from "./holidays/municipal-holiday-settings.server";
import type { EscalaActor } from "./access/access";
import type { EscalaInput } from "./types";

/** Administrative parameter of one branch; absent rows keep the legacy rule so nothing changes silently. */
export async function readBranchProfile(
  tenantId: string,
  branchCode: string,
  db: Pick<Prisma.TransactionClient, "escalaBranchProfile"> = prisma,
): Promise<BranchProfile> {
  const code = canonicalBranchCode(branchCode);
  const row = await db.escalaBranchProfile.findUnique({ where: { tenantId_branchCode: { tenantId, branchCode: code } } });
  return row ? branchProfileSchema.parse({ municipality: row.municipality, closesOnSunday: row.closesOnSunday }) : legacyBranchProfile(code);
}

/** Administrator-only change. Saved revisions keep the profile they were stamped with. */
export async function saveBranchProfile(actor: EscalaActor, branchCode: string, profile: BranchProfile): Promise<BranchProfile> {
  await requireMunicipalHolidayAdministrator(actor);
  const code = canonicalBranchCode(branchCode),
    value = branchProfileSchema.parse(profile);
  await prisma.$transaction(async tx => {
    await tx.escalaBranchProfile.upsert({
      where: { tenantId_branchCode: { tenantId: actor.tenantId, branchCode: code } },
      create: { tenantId: actor.tenantId, branchCode: code, ...value },
      update: value,
    });
    await tx.auditLog.create({
      data: { userId: actor.userId, action: "UPDATE", entity: "EscalaBranchProfile", entityId: `${actor.tenantId}:${code}`, metadata: value },
    });
  });
  return value;
}

/**
 * Stamps the current parameter on a new workspace; saved revisions keep what they were created with.
 * A calendar computed earlier (carried month, approval) used the city before the stamp, so a city change
 * recomputes the local calendar here. Call it before the municipal registry is applied.
 */
export async function withBranchProfile(
  tenantId: string,
  input: EscalaInput,
  db: Pick<Prisma.TransactionClient, "escalaBranchProfile"> = prisma,
): Promise<EscalaInput> {
  const branchProfile = await readBranchProfile(tenantId, input.branchCode, db);
  const stamped = { ...input, branchProfile };
  return branchProfileOf(input).municipality === branchProfile.municipality ? stamped : applyLocalHolidayCalendar(stamped);
}
