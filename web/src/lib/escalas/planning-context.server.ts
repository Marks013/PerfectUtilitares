import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { type EscalaActor, EscalaError } from "./access";
import { preserveCalendarSourceContext } from "./calendar-upgrade";
import { preservePublishedDays, publishedPlanningContext } from "./continuity";
import { addDays } from "./dates";
import { escalaInputSchema } from "./schema";
import type { EscalaInput } from "./types";
import { validateEscala } from "./validation";
import { trainingJourneyIssues } from "./training-journey-guard";
import { trainingWeeklyIssues } from "./training-weekly-continuity";
import { assertTrainingDraftUnchanged } from "./training-draft-guard";

export async function assertTrainingWritable(db: Prisma.TransactionClient, tenantId: string, id: string, previous: EscalaInput,
  next: EscalaInput, publish: boolean) {
  assertTrainingDraftUnchanged(previous, next);
  if (!publish) await assertTrainingBoundary(db, tenantId, id, next);
}

export async function assertTrainingBoundary(db: Prisma.TransactionClient, tenantId: string, id: string, input: EscalaInput,
  peers?: readonly EscalaInput[]) {
  const neighbors = peers ?? await trainingContinuityPeers(db, tenantId, id, input);
  const issue = trainingJourneyIssues(input, neighbors)[0] ?? trainingWeeklyIssues(input, neighbors)[0];
  if (issue) throw new EscalaError(422, issue.code, issue.message);
}

/** Outbound training days are commitments even while the adjacent competence is a draft. */
export async function trainingContinuityPeers(db: Prisma.TransactionClient, tenantId: string, id: string, input: EscalaInput): Promise<EscalaInput[]> {
  const currentRegistrations = new Set((input.trainingTransfers ?? []).filter(link => link.direction === "OUTBOUND").map(link => link.registration));
  const rows = await db.escalaWorkspace.findMany({
    where: { tenantId, branchCode: input.branchCode, id: { not: id }, status: { in: ["DRAFT", "PUBLISHED"] },
      startDate: { lte: addDays(input.endDate, 21) }, endDate: { gte: addDays(input.startDate, -21) },
      ...(currentRegistrations.size ? {} : { revisions: { some: { tenantId,
        input: { path: ["trainingTransfers"], array_contains: [{ direction: "OUTBOUND" }] } } } }) },
    select: { revision: true,
      revisions: { where: { tenantId }, orderBy: { revision: "desc" }, take: 1, select: { revision: true, status: true, input: true } } },
  });
  return rows.flatMap(row => {
    const current = row.revisions?.[0];
    if (!current || (current.status !== "DRAFT" && current.status !== "PUBLISHED") || current.revision !== row.revision) return [];
    const parsed = escalaInputSchema.safeParse(current.input);
    if (!parsed.success || parsed.data.branchCode !== input.branchCode)
      throw new EscalaError(409, "ESCALA_TRAINING_CONTINUITY", "A jornada vinculada a um treinamento de outro período não pôde ser conferida.");
    const registrations = new Set([...currentRegistrations, ...(parsed.data.trainingTransfers ?? [])
      .filter(link => link.direction === "OUTBOUND").map(link => link.registration)]);
    if (!registrations.size) return [];
    const employees = parsed.data.employees.filter(person => registrations.has(person.registration));
    const ids = new Set(employees.map(person => person.id));
    return [{ ...parsed.data, employees, planningCalendarSource: undefined,
      assignments: parsed.data.assignments.filter(day => ids.has(day.employeeId) && (day.date < input.startDate || day.date > input.endDate)) }];
  });
}

export async function planningContext(actor: EscalaActor, id: string, input: EscalaInput, db: Prisma.TransactionClient = prisma) {
  const rows = await db.escalaWorkspace.findMany({
    where: { tenantId: actor.tenantId, branchCode: input.branchCode, id: { not: id }, startDate: { lte: addDays(input.endDate, 21) }, endDate: { gte: addDays(input.startDate, -21) } },
    orderBy: [{ startDate: "asc" }, { id: "asc" }],
    select: { revisions: { where: { tenantId: actor.tenantId, status: "PUBLISHED" }, orderBy: { revision: "desc" }, take: 1, select: { input: true } } },
  });
  const published: EscalaInput[] = [];
  for (const row of rows) {
    const revision = row.revisions?.[0];
    if (!revision) continue;
    const parsed = escalaInputSchema.safeParse(revision.input);
    if (!parsed.success) throw new EscalaError(409, "ESCALA_PUBLISHED_CONTINUITY", "Uma proposta publicada da filial não pôde ser conferida.");
    published.push(parsed.data);
  }
  const training = await trainingContinuityPeers(db, actor.tenantId, id, input);
  const contextual = preserveCalendarSourceContext(input,
    preservePublishedDays(publishedPlanningContext(input, [...published, ...training]), [...published, ...training]));
  await assertTrainingBoundary(db, actor.tenantId, id, contextual, [...published, ...training]);
  return contextual;
}

const continuityCodes = new Set(["WORK_STREAK", "SUNDAY_ROTATION", "INTER_SHIFT_REST", "WEEKLY_REST", "OFF_OCCUPIED", "CONSECUTIVE_OFF", "CONSECUTIVE_PENDING", "INPUT_INVALID"]);

export function assertPublishedBoundary(input: EscalaInput, baseline: EscalaInput) {
  const key = (entry: { code: string; employeeId?: string; date?: string; message: string }) => JSON.stringify([entry.code, entry.employeeId, entry.date, entry.message]);
  const existing = new Set(validateEscala(baseline).issues.filter((entry) => continuityCodes.has(entry.code)).map(key));
  const issue = validateEscala(input).issues.find((entry) => continuityCodes.has(entry.code) && !existing.has(key(entry)));
  if (issue) throw new EscalaError(409, "ESCALA_PUBLISHED_CONTINUITY", `A proposta rompe a continuidade de uma escala publicada${issue.date ? ` em ${issue.date}` : ""}: ${issue.message}`);
}
