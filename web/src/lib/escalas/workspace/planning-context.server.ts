import { all, and, db, type DatabaseExecutor, type Transaction } from "@/lib/db";
import { jsonPathArrayContains } from "@/lib/db-sql";
import { type EscalaActor, EscalaError } from "../access/access";
import { preserveCalendarSourceContext } from "../calendar/calendar-upgrade";
import { preservePublishedDays, publishedPlanningContext } from "../calendar/continuity";
import { addDays } from "../dates";
import type { ZodError } from "zod";
import { publishedDayIndex } from "../calendar/publication-day-index";
import { escalaInputSchema } from "../schema";
import type { EscalaInput } from "../types";
import { validateEscala } from "../validation/validation";
import { trainingJourneyIssues } from "../training/training-journey-guard";
import { trainingWeeklyIssues } from "../training/training-weekly-continuity";
import { assertTrainingDraftUnchanged } from "../training/training-draft-guard";

export async function assertTrainingWritable(
  executor: DatabaseExecutor,
  tenantId: string,
  id: string,
  previous: EscalaInput,
  next: EscalaInput,
  publish: boolean,
) {
  assertTrainingDraftUnchanged(previous, next);
  if (!publish) await assertTrainingBoundary(executor, tenantId, id, next);
}

export async function assertTrainingBoundary(executor: DatabaseExecutor, tenantId: string, id: string, input: EscalaInput, peers?: readonly EscalaInput[]) {
  const neighbors = peers ?? (await trainingContinuityPeers(executor, tenantId, id, input));
  const issue = trainingJourneyIssues(input, neighbors)[0] ?? trainingWeeklyIssues(input, neighbors)[0];
  if (issue) throw new EscalaError(422, issue.code, issue.message);
}

/** Outbound training days are commitments even while the adjacent competence is a draft. */
async function trainingContinuityPeers(executor: DatabaseExecutor, tenantId: string, id: string, input: EscalaInput): Promise<EscalaInput[]> {
  const currentRegistrations = new Set((input.trainingTransfers ?? []).filter(link => link.direction === "OUTBOUND").map(link => link.registration));
  const rows = await executor.orm.public.EscalaWorkspace.where((plan, { fns }) =>
    and(
      plan.tenantId.eq(tenantId),
      plan.branchCode.eq(input.branchCode),
      plan.id.neq(id),
      plan.status.in(["DRAFT", "PUBLISHED"]),
      plan.startDate.lte(addDays(input.endDate, 21)),
      plan.endDate.gte(addDays(input.startDate, -21)),
      currentRegistrations.size
        ? all()
        : plan.revisions.some(version =>
            and(version.tenantId.eq(tenantId), jsonPathArrayContains(fns, version.input, ["trainingTransfers"], [{ direction: "OUTBOUND" }])),
          ),
    ),
  )
    .select("revision")
    .include("revisions", versions =>
      versions
        .where({ tenantId })
        .orderBy(version => version.revision.desc())
        .limit(1)
        .select("revision", "status", "input"),
    )
    .all();
  return rows.flatMap(row => {
    const current = row.revisions?.[0];
    if (!current || (current.status !== "DRAFT" && current.status !== "PUBLISHED") || current.revision !== row.revision) return [];
    const parsed = escalaInputSchema.safeParse(current.input);
    if (!parsed.success || parsed.data.branchCode !== input.branchCode)
      throw new EscalaError(409, "ESCALA_TRAINING_CONTINUITY", "A jornada vinculada a um treinamento de outro período não pôde ser conferida.");
    const registrations = new Set([
      ...currentRegistrations,
      ...(parsed.data.trainingTransfers ?? []).filter(link => link.direction === "OUTBOUND").map(link => link.registration),
    ]);
    if (!registrations.size) return [];
    const employees = parsed.data.employees.filter(person => registrations.has(person.registration));
    const ids = new Set(employees.map(person => person.id));
    return [
      {
        ...parsed.data,
        employees,
        planningCalendarSource: undefined,
        assignments: parsed.data.assignments.filter(day => ids.has(day.employeeId) && (day.date < input.startDate || day.date > input.endDate)),
      },
    ];
  });
}

const dateLabel = (date: string) => date.split("-").reverse().join("/");
const periodLabel = (period: { startDate?: string; endDate?: string }) =>
  period.startDate && period.endDate ? ` de ${dateLabel(period.startDate)} a ${dateLabel(period.endDate)} (${monthLabel(period.startDate)})` : "";
const monthLabel = (date: string) =>
  new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));

/** Names the neighbor publication and the fields the current rules cannot read; never prints stored values. */
function unreadablePublication(
  period: { startDate?: string; endDate?: string },
  error: ZodError,
  code: "ESCALA_PUBLISHED_CONTINUITY" | "ESCALA_PUBLISHED_OVERLAP",
) {
  const fields = [...new Set(error.issues.map(issue => `${issue.path.join(".") || "(raiz)"} (${issue.code})`))].slice(0, 5).join(", ");
  return new EscalaError(
    409,
    code,
    `A escala publicada desta filial${periodLabel(period)} não pôde ser lida pelas regras atuais. Campos: ${fields}. Reabra essa publicação e publique-a de novo; depois repita esta ação. Se o problema continuar, envie ao suporte a filial, este período e os campos acima.`,
  );
}

/** Publications of the neighbor periods, each with the revision that is official today. */
function publishedPeers(executor: DatabaseExecutor, tenantId: string, id: string, branchCode: string, firstDate: string, lastDate: string) {
  return executor.orm.public.EscalaWorkspace.where(plan =>
    and(
      plan.tenantId.eq(tenantId),
      plan.branchCode.eq(branchCode),
      plan.id.neq(id),
      plan.status.eq("PUBLISHED"),
      plan.startDate.lte(lastDate),
      plan.endDate.gte(firstDate),
    ),
  )
    .orderBy([plan => plan.startDate.asc(), plan => plan.id.asc()])
    .select("startDate", "endDate")
    .include("revisions", versions =>
      versions
        .where({ tenantId, status: "PUBLISHED" })
        .orderBy(version => version.revision.desc())
        .limit(1)
        .select("input"),
    )
    .all();
}

/** Only plannings published now count: a reopened one is a draft again, so its older published revision no longer binds the neighbor. */
export async function readPublishedPlanningPeers(actor: EscalaActor, id: string, input: EscalaInput, executor: DatabaseExecutor = db) {
  const rows = await publishedPeers(executor, actor.tenantId, id, input.branchCode, addDays(input.startDate, -21), addDays(input.endDate, 21));
  const published: EscalaInput[] = [];
  for (const row of rows) {
    const revision = row.revisions[0];
    if (!revision) continue;
    const parsed = escalaInputSchema.safeParse(revision.input);
    if (!parsed.success) throw unreadablePublication(row, parsed.error, "ESCALA_PUBLISHED_CONTINUITY");
    published.push(parsed.data);
  }
  return published;
}

export async function planningContext(actor: EscalaActor, id: string, input: EscalaInput, executor: DatabaseExecutor = db) {
  const published = await readPublishedPlanningPeers(actor, id, input, executor);
  const training = await trainingContinuityPeers(executor, actor.tenantId, id, input);
  const contextual = preserveCalendarSourceContext(
    input,
    preservePublishedDays(publishedPlanningContext(input, [...published, ...training], published), [...published, ...training], published),
  );
  await assertTrainingBoundary(executor, actor.tenantId, id, contextual, [...published, ...training]);
  return contextual;
}

const continuityCodes = new Set([
  "WORK_STREAK",
  "SUNDAY_ROTATION",
  "INTER_SHIFT_REST",
  "WEEKLY_REST",
  "OFF_OCCUPIED",
  "CONSECUTIVE_OFF",
  "CONSECUTIVE_PENDING",
  "INPUT_INVALID",
]);
const weeklyContinuityCodes = new Set(["FIVE_BY_TWO", "WEEKLY_LIMIT", "WEEKLY_MINUTES", "MIXED_42_WEEK"]);

export function assertPublishedBoundary(input: EscalaInput, baseline: EscalaInput) {
  const key = (entry: { code: string; employeeId?: string; date?: string; message: string }) =>
    JSON.stringify([entry.code, entry.employeeId, entry.date, entry.message]);
  const affectsContinuity = (entry: ReturnType<typeof validateEscala>["issues"][number]) =>
    continuityCodes.has(entry.code) ||
    (weeklyContinuityCodes.has(entry.code) &&
      (Boolean(entry.periodStart && entry.periodStart < input.startDate) || Boolean(entry.periodEnd && entry.periodEnd > input.endDate)));
  const existing = new Set(validateEscala(baseline).issues.filter(affectsContinuity).map(key));
  const added = validateEscala(input).issues.filter(entry => affectsContinuity(entry) && !existing.has(key(entry)));
  if (!added.length) return;
  throw new EscalaError(409, "ESCALA_PUBLISHED_CONTINUITY", publishedBoundaryMessage(input, added));
}

/** Says which neighbor month, which people and which days break the join, and what to change. */
function publishedBoundaryMessage(input: EscalaInput, added: ReturnType<typeof validateEscala>["issues"]) {
  const people = new Map(input.employees.map(person => [person.id, person]));
  const sides = new Set<string>();
  const byPerson = new Map<string, { label: string; days: Set<string>; message: string }>();
  for (const entry of added) {
    const reference = entry.periodStart ?? entry.date;
    if (reference && reference < input.startDate) sides.add(monthLabel(addDays(input.startDate, -1)));
    else if ((entry.periodEnd ?? entry.date ?? "") > input.endDate) sides.add(monthLabel(addDays(input.endDate, 1)));
    const person = entry.employeeId ? people.get(entry.employeeId) : undefined;
    const label = person ? `Matrícula ${person.registration}` : "Equipe";
    const group = byPerson.get(label) ?? { label, days: new Set<string>(), message: entry.message };
    if (entry.date) group.days.add(dateLabel(entry.date));
    // Week split across the months: name the days of this draft that can become a rest, so the fix is one click away.
    if (entry.employeeId && entry.periodStart && entry.periodEnd && weeklyContinuityCodes.has(entry.code)) {
      const from = entry.periodStart > input.startDate ? entry.periodStart : input.startDate;
      const to = entry.periodEnd < input.endDate ? entry.periodEnd : input.endDate;
      const options = input.assignments
        .filter(day => day.employeeId === entry.employeeId && day.kind === "WORK" && day.date >= from && day.date <= to && !day.locked)
        .map(day => dateLabel(day.date));
      if (options.length)
        group.message += ` Para resolver, troque por folga um destes dias de trabalho de ${monthLabel(from)}: ${options.slice(0, 4).join(", ")}.`;
    }
    byPerson.set(label, group);
  }
  const listed = [...byPerson.values()]
    .slice(0, 5)
    .map(group => `${group.label}${group.days.size ? ` em ${[...group.days].slice(0, 3).join(", ")}` : ""}: ${group.message}`);
  const more = byPerson.size > 5 ? ` e mais ${byPerson.size - 5} pessoa(s)` : "";
  const neighbor = sides.size ? [...sides].join(" e ") : "o mês vizinho";
  return `Este planejamento não encaixa com ${neighbor} já publicado. ${listed.join(" | ")}${more}. Ajuste a folga ou o horário desses dias no rascunho, ou reabra e publique de novo o mês vizinho se ele mudou. A publicação vizinha não foi alterada.`;
}

/** Validate the publication against the official adjacent snapshots while holding the branch lock. */
export async function preservePublishedContinuity(tx: Transaction, actor: EscalaActor, id: string, input: EscalaInput) {
  // affectedCount discards SELECT result fields; pg_advisory_xact_lock's void value is never deserialized.
  const lockKey = `escalas-publication:${JSON.stringify([actor.tenantId, input.branchCode])}`;
  await tx.execute(tx.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.affectedCount().build());
  const firstDate = addDays(input.startDate, -21);
  const lastDate = addDays(input.endDate, 21);
  const peers = await publishedPeers(tx, actor.tenantId, id, input.branchCode, firstDate, lastDate);
  const current = publishedDayIndex(input, firstDate, lastDate);
  const published: EscalaInput[] = [];
  for (const peer of peers) {
    const revision = peer.revisions[0];
    if (!revision) continue;
    const parsed = escalaInputSchema.safeParse(revision.input);
    if (!parsed.success) throw unreadablePublication(peer, parsed.error, "ESCALA_PUBLISHED_OVERLAP");
    published.push(parsed.data);
    const previous = publishedDayIndex(parsed.data, firstDate, lastDate);
    for (const [key, day] of current) {
      const other = previous.get(key);
      // Compare schedules to schedules and declared history to schedules. Never treat a plan as time-clock evidence.
      if (
        other &&
        (day.scheduled || other.scheduled) &&
        (day.signature !== other.signature || (day.scheduled && other.scheduled && day.holidayRestApproved !== other.holidayRestApproved))
      ) {
        throw new EscalaError(
          409,
          "ESCALA_PUBLISHED_OVERLAP",
          `A matrícula ${day.registration} diverge da escala publicada${periodLabel(peer)} ` +
            `em ${day.date.split("-").reverse().join("/")}` +
            `${day.holidayRestApproved !== other.holidayRestApproved && day.signature === other.signature ? " (folga em feriado aprovada só de um lado)" : ""}` +
            `. Compatibilize esse dia e o histórico informado antes de publicar; o histórico não foi alterado.`,
        );
      }
    }
  }
  const peersWithTraining = [...published, ...(await trainingContinuityPeers(tx, actor.tenantId, id, input))];
  const contextual = preserveCalendarSourceContext(input, publishedPlanningContext(input, peersWithTraining, published));
  await assertTrainingBoundary(tx, actor.tenantId, id, contextual, peersWithTraining);
  assertPublishedBoundary(contextual, input);
  for (const peer of published) {
    if (peer.startDate > input.startDate) {
      const earlier = published.filter(other => other !== peer);
      assertPublishedBoundary(
        publishedPlanningContext(peer, [...earlier, input], earlier, [...earlier, input]),
        publishedPlanningContext(peer, earlier, earlier),
      );
    }
  }
  return contextual;
}
