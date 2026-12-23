import type { Prisma } from "@/generated/prisma/client";
import { addDays } from "../dates";
import { EscalaError } from "../errors";
import { escalaInputSchema } from "../schema";

type AbsenceRange = { registration: string; startDate: string; endDate: string | null };

/** Validate whole new/extended intervals. The caller holds the tenant lock on write paths. */
export async function assertNoTrainingAbsenceOverlap(tx: Prisma.TransactionClient, tenantId: string, events: readonly AbsenceRange[]) {
  if (!events.length) return;
  const byRegistration = new Map<string, AbsenceRange[]>();
  let first = events[0].startDate;
  let last = events[0].endDate;
  for (const event of events) {
    const existing = byRegistration.get(event.registration) ?? [];
    existing.push(event);
    byRegistration.set(event.registration, existing);
    if (event.startDate < first) first = event.startDate;
    if (last !== null && (event.endDate === null || event.endDate > last)) last = event.endDate;
  }
  const rows = await tx.escalaWorkspace.findMany({
    where: {
      tenantId,
      status: "DRAFT",
      endDate: { gte: first },
      ...(last ? { startDate: { lte: last } } : {}),
      revisions: {
        some: {
          tenantId,
          OR: [
            { input: { path: ["trainingTransfers"], array_contains: [{ direction: "OUTBOUND" }] } },
            { input: { path: ["trainingTransfers"], array_contains: [{ direction: "INBOUND" }] } },
          ],
        },
      },
    },
    select: {
      branchCode: true,
      revision: true,
      revisions: {
        where: { tenantId },
        orderBy: { revision: "desc" },
        take: 1,
        select: { revision: true, status: true, input: true },
      },
    },
  });
  for (const row of rows) {
    // Historical records can select the row in SQL, but only its current revision
    // decides whether a training placement is still committed.
    const current = row.revisions[0];
    const parsed = escalaInputSchema.safeParse(current?.input);
    if (!parsed.success || parsed.data.branchCode !== row.branchCode || row.revision !== current?.revision || current.status !== "DRAFT") {
      throw new EscalaError(409, "ESCALA_TRAINING_CONTINUITY", "Não foi possível conferir a escala vinculada ao treinamento.");
    }
    for (const link of parsed.data.trainingTransfers ?? []) {
      const ranges = byRegistration.get(link.registration);
      if (!ranges) continue;
      for (const day of link.days) {
        if (day.kind !== "WORK" && day.kind !== "DUTY") continue;
        const end = day.overnight ? addDays(day.date, 1) : day.date;
        const overlap = ranges.find(event => event.startDate <= end && (event.endDate === null || day.date <= event.endDate));
        if (!overlap) continue;
        const date = overlap.startDate < day.date ? day.date : overlap.startDate;
        throw new EscalaError(
          409,
          "ESCALA_TRAINING_ABSENCE_OVERLAP",
          `Já existe treinamento confirmado em ${date.split("-").reverse().join("/")}. Confira a realocação antes de lançar o afastamento.`,
        );
      }
    }
  }
}
