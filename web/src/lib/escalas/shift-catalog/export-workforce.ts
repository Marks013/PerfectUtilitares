import { prisma } from "@/lib/prisma";
import type { EscalaActor } from "../access";
import { EscalaError } from "../errors";
import { escalaWorkforceSnapshotSchema } from "../global-workforce-domain";

/** TXT files have no effective date. Read current absences again at download. */
export async function currentTurnoWorkforceAbsences(actor: EscalaActor, today: string): Promise<ReadonlySet<string>> {
  const row = await prisma.escalaWorkforce.findUnique({ where: { tenantId: actor.tenantId }, select: { snapshot: true } });
  if (!row) return new Set();
  const snapshot = escalaWorkforceSnapshotSchema.safeParse(row.snapshot);
  if (!snapshot.success) throw new EscalaError(409, "ESCALA_WORKFORCE_INVALID", "A base global não passou na conferência.");
  // The company-wide registration uniquely identifies the person, even after transfer.
  return new Set(snapshot.data.absences.filter(absence => absence.startDate <= today
    && (absence.endDate === null || absence.endDate >= today)).map(absence => absence.registration));
}
