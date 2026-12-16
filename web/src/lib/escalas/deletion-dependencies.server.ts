import type { Prisma } from "@/generated/prisma/client";
import { addDays, isDate } from "./dates";
import { isEscalaPlanningParticipant } from "./eligibility";
import { EscalaError } from "./errors";
import { publishedDayIndex } from "./publication-day-index";
import { escalaInputSchema } from "./schema";
import type { EscalaInput } from "./types";

type Plan = { id: string; tenantId: string; branchCode: string; startDate: string; endDate: string };
const dayKey = (registration: string, date: string) => JSON.stringify([registration, date]);

function dependency(message: string) {
  return new EscalaError(409, "ESCALA_DELETE_DEPENDENCY", message);
}

export async function assertNoExternalPlanReferences(db: Prisma.TransactionClient, plan: Plan) {
  const { id, tenantId } = plan;
  const reference = await db.escalaRevision.findFirst({
    where: { tenantId, workspaceId: { not: id }, OR: [
      { input: { path: ["planningCalendarSource", "workspaceId"], equals: id } },
      { status: "PUBLISHED", input: { path: ["trainingTransfers"], array_contains: [{ peerWorkspaceId: id }] } },
    ] }, select: { id: true },
  });
  if (reference) throw dependency("Outro planejamento mantém um vínculo com esta origem de calendário ou com uma realocação publicada. Nenhuma revisão foi removida.");
}

async function* publishedInputs(db: Prisma.TransactionClient, where: Prisma.EscalaRevisionWhereInput, plan: Plan) {
  const take = 4;
  let after: string | undefined;
  for (;;) {
    const page = await db.escalaRevision.findMany({
      where: { ...where, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" }, take, select: { id: true, input: true },
    });
    for (const row of page) {
      const parsed = escalaInputSchema.safeParse(row.input);
      if (!parsed.success || parsed.data.branchCode !== plan.branchCode) {
        throw dependency("Uma revisão publicada necessária para conferir a continuidade não pôde ser lida. Nenhuma revisão foi removida.");
      }
      yield parsed.data;
    }
    if (page.length < take) return;
    after = page.at(-1)?.id;
  }
}

function officialDays(input: EscalaInput, firstDate: string, lastDate: string) {
  const days = new Set([...publishedDayIndex(input, firstDate, lastDate)]
    .filter(([, day]) => day.scheduled).map(([key]) => key));
  const employees = new Map(input.employees.filter(isEscalaPlanningParticipant).map(person => [person.id, person]));
  const overnight = new Set(input.shifts.filter(shift => shift.segments.some(segment => segment.kind === "WORK" && segment.end > 1440)).map(shift => shift.id));
  for (const day of input.assignments) {
    if (day.kind !== "WORK" || !day.shiftId || !overnight.has(day.shiftId)) continue;
    const person = employees.get(day.employeeId);
    if (!person || day.date < person.activeFrom || person.activeUntil && day.date > person.activeUntil) continue;
    const next = addDays(day.date, 1);
    if (next >= firstDate && next <= lastDate) days.add(dayKey(person.registration, next));
  }
  return days;
}

export async function assertNoOperationalPlanData(db: Prisma.TransactionClient, { id, tenantId }: Plan) {
  const scope = { tenantId, workspaceId: id };
  const events = await db.escalaHolidayWorkHours.findMany({
    where: scope, orderBy: { revision: "desc" },
    select: { employeeId: true, date: true, revision: true, removed: true },
  });
  // An event applies until the next change for that person and date, including
  // publications made without a new entry. A withdrawal does not erase those.
  const newer = new Map<string, number>();
  let publications: { revision: number }[] | undefined;
  for (const event of events) {
    const key = dayKey(event.employeeId, event.date);
    const until = newer.get(key);
    newer.set(key, event.revision);
    if (event.removed) continue;
    if (until === undefined) throw new EscalaError(409, "ESCALA_DELETE_HOLIDAY_HOURS", "Há horas de feriado registradas neste planejamento. A exclusão foi interrompida para preservar os lançamentos.");
    publications ??= await db.escalaRevision.findMany({
      where: { ...scope, status: "PUBLISHED" }, select: { revision: true },
    });
    if (publications.some(({ revision }) => revision >= event.revision && revision < until)) {
      throw dependency("Uma revisão publicada contém trabalho em feriado. A retirada posterior não apaga esse histórico.");
    }
  }
  const calculation = await db.escalaSolveOperation.findFirst({
    where: { ...scope, state: { in: ["CREATED", "RUNNING", "CANCEL_REQUESTED"] }, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  if (calculation) throw new EscalaError(409, "ESCALA_DELETE_SOLVE_ACTIVE", "Há um cálculo em andamento neste planejamento. Aguarde ou cancele a proposta antes de excluir.");
}

/** Called under the branch publication lock. Proximity only selects candidates; it does not prove a dependency. */
export async function assertPublishedPlanCanBeDeleted(db: Prisma.TransactionClient, plan: Plan) {
  const { id, tenantId, branchCode, startDate, endDate } = plan;
  const scope = { tenantId, workspaceId: id };
  const training = await db.escalaRevision.findFirst({
    where: { ...scope, status: "PUBLISHED", OR: ["OUTBOUND", "INBOUND"].map(direction => ({
      input: { path: ["trainingTransfers"], array_contains: [{ direction }] },
    })) }, select: { id: true },
  });
  if (training) throw dependency("Uma revisão deste planejamento registra uma realocação publicada. O histórico de treinamento foi preservado.");

  const firstDate = addDays(startDate, -21), lastDate = addDays(endDate, 21);
  const peerScope: Prisma.EscalaRevisionWhereInput = {
    tenantId, workspaceId: { not: id }, status: "PUBLISHED",
    workspace: { tenantId, branchCode, startDate: { lte: lastDate }, endDate: { gte: firstDate } },
  };
  const sourceDays = new Set<string>();
  for await (const input of publishedInputs(db, { ...scope, status: "PUBLISHED" }, plan)) {
    for (const key of officialDays(input, firstDate, lastDate)) sourceDays.add(key);
  }
  if (!sourceDays.size) return;
  for await (const neighbor of publishedInputs(db, peerScope, plan)) {
    const shared = [...officialDays(neighbor, firstDate, lastDate)].some(key => sourceDays.has(key))
      || neighbor.employees.some(person => isEscalaPlanningParticipant(person)
        && [...person.planningHistory ?? [], ...person.planningFuture ?? []]
          .some(day => isDate(day.date) && sourceDays.has(dayKey(person.registration, day.date))));
    if (shared) throw dependency("Uma escala publicada compartilha dias ou usa marcações deste planejamento no histórico. Nenhuma revisão foi removida.");
  }
}
