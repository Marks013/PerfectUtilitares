import { prisma } from "@/lib/prisma";
import type { EscalaActor } from "../access/access";
import { EscalaError } from "../errors";
import { escalaWorkforceSnapshotSchema, type EscalaWorkforceSnapshot } from "../workforce/global-workforce-domain";

/** The latest imported registry, which holds the clock payroll currently has. */
export async function currentTurnoWorkforce(actor: EscalaActor) {
  const row = await prisma.escalaWorkforce.findUnique({ where: { tenantId: actor.tenantId }, select: { snapshot: true } });
  const people = new Map<string, EscalaWorkforceSnapshot["people"][number]>();
  if (!row) return people;
  const snapshot = escalaWorkforceSnapshotSchema.safeParse(row.snapshot);
  if (!snapshot.success) throw new EscalaError(409, "ESCALA_WORKFORCE_INVALID", "A base global não passou na conferência.");
  // The company-wide registration uniquely identifies the person, even after transfer.
  for (const person of snapshot.data.people) people.set(person.employee.registration, person);
  return people;
}
