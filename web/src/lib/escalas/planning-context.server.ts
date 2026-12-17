import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { type EscalaActor, EscalaError } from "./access";
import { preserveCalendarSourceContext } from "./calendar-upgrade";
import { preservePublishedDays, publishedPlanningContext } from "./continuity";
import { addDays } from "./dates";
import { publishedDayIndex } from "./publication-day-index";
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
async function trainingContinuityPeers(db: Prisma.TransactionClient, tenantId: string, id: string, input: EscalaInput): Promise<EscalaInput[]> {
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

export async function readPublishedPlanningPeers(actor: EscalaActor, id: string, input: EscalaInput, db: Prisma.TransactionClient = prisma) {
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
  return published;
}

export async function planningContext(actor: EscalaActor, id: string, input: EscalaInput, db: Prisma.TransactionClient = prisma) {
  const published = await readPublishedPlanningPeers(actor, id, input, db);
  const training = await trainingContinuityPeers(db, actor.tenantId, id, input);
  const contextual = preserveCalendarSourceContext(input,
    preservePublishedDays(publishedPlanningContext(input, [...published, ...training], published), [...published, ...training], published));
  await assertTrainingBoundary(db, actor.tenantId, id, contextual, [...published, ...training]);
  return contextual;
}

const continuityCodes = new Set(["WORK_STREAK", "SUNDAY_ROTATION", "INTER_SHIFT_REST", "WEEKLY_REST", "OFF_OCCUPIED", "CONSECUTIVE_OFF", "CONSECUTIVE_PENDING", "INPUT_INVALID"]);
const weeklyContinuityCodes = new Set(["FIVE_BY_TWO", "WEEKLY_LIMIT", "WEEKLY_MINUTES", "MIXED_42_WEEK"]);

export function assertPublishedBoundary(input: EscalaInput, baseline: EscalaInput) {
  const key = (entry: { code: string; employeeId?: string; date?: string; message: string }) => JSON.stringify([entry.code, entry.employeeId, entry.date, entry.message]);
  const affectsContinuity = (entry: ReturnType<typeof validateEscala>["issues"][number]) =>
    continuityCodes.has(entry.code) || weeklyContinuityCodes.has(entry.code)
      && (Boolean(entry.periodStart && entry.periodStart < input.startDate) || Boolean(entry.periodEnd && entry.periodEnd > input.endDate));
  const existing = new Set(validateEscala(baseline).issues.filter(affectsContinuity).map(key));
  const issue = validateEscala(input).issues.find((entry) => affectsContinuity(entry) && !existing.has(key(entry)));
  if (issue) throw new EscalaError(409, "ESCALA_PUBLISHED_CONTINUITY", `A proposta rompe a continuidade de uma escala publicada${issue.date ? ` em ${issue.date}` : ""}: ${issue.message}`);
}

/** Validate the publication against the official adjacent snapshots while holding the branch lock. */
export async function preservePublishedContinuity(tx: Prisma.TransactionClient, actor: EscalaActor, id: string, input: EscalaInput) {
  // executeRaw discards SELECT result fields; pg_advisory_xact_lock's void value is never deserialized.
  const lockKey = `escalas-publication:${JSON.stringify([actor.tenantId, input.branchCode])}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
  const firstDate = addDays(input.startDate, -21);
  const lastDate = addDays(input.endDate, 21);
  const peers = await tx.escalaWorkspace.findMany({
    where: { tenantId: actor.tenantId, branchCode: input.branchCode, id: { not: id }, startDate: { lte: lastDate }, endDate: { gte: firstDate } },
    orderBy: [{ startDate: "asc" }, { id: "asc" }],
    select: { startDate: true, endDate: true, revisions: { where: { tenantId: actor.tenantId, status: "PUBLISHED" }, orderBy: { revision: "desc" }, take: 1, select: { input: true } } },
  });
  const current = publishedDayIndex(input, firstDate, lastDate);
  const published: EscalaInput[] = [];
  for (const peer of peers) {
    const revision = peer.revisions[0];
    if (!revision) continue;
    const parsed = escalaInputSchema.safeParse(revision.input);
    if (!parsed.success) throw new EscalaError(409, "ESCALA_PUBLISHED_OVERLAP", `A publicação desta filial de ${peer.startDate} a ${peer.endDate} não pôde ser conferida. Revise os períodos e seus históricos e, se o planejamento não abrir, encaminhe a filial e o período ao suporte antes de publicar.`);
    published.push(parsed.data);
    const previous = publishedDayIndex(parsed.data, firstDate, lastDate);
    for (const [key, day] of current) {
      const other = previous.get(key);
      // Compare schedules to schedules and declared history to schedules. Never treat a plan as time-clock evidence.
      if (other && (day.scheduled || other.scheduled) && (day.signature !== other.signature
        || day.scheduled && other.scheduled && day.holidayRestApproved !== other.holidayRestApproved)) {
        throw new EscalaError(409, "ESCALA_PUBLISHED_OVERLAP", `Há divergência com uma escala já publicada desta filial em ${day.date}. Compatibilize as revisões e o histórico informado antes de publicar; o histórico não foi alterado.`);
      }
    }
  }
  const peersWithTraining = [...published, ...await trainingContinuityPeers(tx, actor.tenantId, id, input)];
  const contextual = preserveCalendarSourceContext(input, publishedPlanningContext(input, peersWithTraining, published));
  await assertTrainingBoundary(tx, actor.tenantId, id, contextual, peersWithTraining);
  assertPublishedBoundary(contextual, input);
  for (const peer of published) {
    if (peer.startDate > input.startDate) {
      const earlier = published.filter((other) => other !== peer);
      assertPublishedBoundary(publishedPlanningContext(peer, [...earlier, input], earlier, [...earlier, input]), publishedPlanningContext(peer, earlier, earlier));
    }
  }
  return contextual;
}
