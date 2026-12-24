import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { missingClosedHolidayAssignments } from "../calendar/closed-holiday-assignments";
import { publishedPlanningContext } from "../calendar/continuity";
import { addDays, dateRange, dayOfWeek, escalaDuration, operationalDates } from "../dates";
import { EscalaError } from "../errors";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { generationScenarioBasis, matchesGenerationScenarioBasis } from "../hours/hours-reference";
import { effectiveWeeklyMinutes } from "../validation/labor-rules";
import { planningWeekStart, planningWeekEnd } from "../calendar/planning-calendar";
import { referenceNotices } from "../hours/reference-notices";
import { applyBranchRestCalendar, usesFixedWeekendProfile } from "../rest/rest-configuration";
import { escalaInputSchema } from "../schema";
import { fitsStoreClosing, storeClosingMinutes } from "../hours/store-hours";
import { matchesTrainingManualShift, planTrainingWorkMark, trainingManualShiftConflict } from "./training-assignment-plan";
import { trainingJourneyIssues } from "./training-journey-guard";
import type { TrainingPlacement } from "./training-placement";
import type { TrainingPreviewCommand, TrainingPreviewWorkspace } from "./training-preview";
import { trainingWeeklyIssues } from "./training-weekly-continuity";
import type { EscalaAssignment, EscalaInput, EscalaTrainingTransfer } from "../types";
import { validateSavedEscala } from "../validation/validation";
import { validateJourney, workJourney } from "../validation/validation-time";

export type TrainingDraft = TrainingPreviewWorkspace & { id: string; revision: number; approvedPolicyVersionId: string | null };

const failure = (message: string, date?: string): never => {
  throw new EscalaError(422, "ESCALA_TRAINING_DRAFT", date ? `${date.split("-").reverse().join("/")}: ${message}` : message);
};
const byDay = (input: EscalaInput, employeeId: string) => new Map(input.assignments.filter(day => day.employeeId === employeeId).map(day => [day.date, day]));

type Edge = { origin: TrainingDraft; destination: TrainingDraft; link: EscalaTrainingTransfer };

/** An empty cell on a store-closed holiday is a holiday, not a gap in the week. Read-only: never saved. */
function withClosedHolidays(input: EscalaInput): EscalaInput {
  const missing = missingClosedHolidayAssignments(input);
  return missing.length ? { ...input, assignments: [...input.assignments, ...missing] } : input;
}

function reviewChronology(drafts: readonly TrainingDraft[], command: TrainingPreviewCommand, affected: ReadonlySet<string>) {
  const peers = drafts.filter(row => row.input.branchCode === command.branchCode);
  const first = addDays(command.startDate, -7),
    last = addDays(command.endDate, 7);
  const ruleCodes = new Set([
    "WORK_STREAK",
    "INTER_SHIFT_REST",
    "WEEKLY_REST",
    "OFF_OCCUPIED",
    "WEEKLY_LIMIT",
    "SUNDAY_ROTATION",
    "CIVIL_TIME_INVALID",
    "DAILY_LIMIT",
  ]);
  for (const row of peers) {
    if (!affected.has(row.id)) continue;
    const person = row.input.employees.find(person => person.registration === command.registration);
    if (!person) failure("O colaborador não foi encontrado no rascunho de origem.");
    const contextual = publishedPlanningContext(
      withClosedHolidays(row.input),
      peers.filter(peer => peer !== row).map(peer => withClosedHolidays(peer.input)),
    );
    const issue = validateSavedEscala(contextual).issues.find(
      issue =>
        issue.employeeId === person?.id &&
        issue.severity === "ERROR" &&
        ruleCodes.has(issue.code) &&
        (!issue.date || (issue.date >= first && issue.date <= last)),
    );
    if (issue) failure(issue.message, issue.date);
    // A competence boundary is not an extra allowance, even if a cropped week is present on both plans.
    const staff = contextual.employees.find(item => item.id === person?.id);
    if (!staff) continue;
    const days = new Map(
      [
        ...(staff.planningHistory ?? []),
        ...staff.history,
        ...(staff.planningFuture ?? []),
        ...contextual.assignments.filter(day => day.employeeId === staff.id),
      ].map(day => [day.date, day]),
    );
    const convention = { planningWeekStartsOn: row.input.planningWeekStartsOn };
    const weekStarts = new Set([command.startDate, command.endDate].map(date => planningWeekStart(date, convention)));
    for (const start of weekStarts) {
      const end = planningWeekEnd(start, convention);
      if ((start >= row.input.startDate && end <= row.input.endDate) || start > row.input.endDate || end < row.input.startDate) continue;
      if (dateRange(start, end).some(date => date >= staff.activeFrom && (!staff.activeUntil || date <= staff.activeUntil) && !days.has(date)))
        failure("Complete a semana na virada do período para conferir a carga e o descanso.", start);
      const shifts = new Map(contextual.shifts.map(shift => [shift.id, shift]));
      const work = [...days.values()].filter(day => day.date >= start && day.date <= end && day.kind === "WORK");
      const total = work.reduce(
        (sum, day) =>
          sum +
          (shifts.get(day.shiftId ?? "")?.segments.reduce((minutes, segment) => minutes + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0) ??
            0),
        0,
      );
      if (total > Math.min(effectiveWeeklyMinutes(staff, start, row.input), row.input.policy.weeklyLimit * 60))
        failure("A soma da jornada na virada excede o limite da semana.", start);
    }
  }
}

/** Complete, immutable source marks are mirrored, never replaced by a second scheduling variable. */
export function buildTrainingDraftPlan(id: string, command: TrainingPreviewCommand, drafts: readonly TrainingDraft[], editingExisting = false) {
  const placement: TrainingPlacement = {
    id,
    registration: command.registration,
    fromBranchCode: command.branchCode,
    toBranchCode: command.destinationBranchCode,
    startDate: command.startDate,
    endDate: command.endDate,
  };
  const edges = new Map<string, Edge>();
  const visible = new Map(drafts.filter(draft => draft.status === "DRAFT").map(draft => [draft.id, new Set(operationalDates(draft.input))]));
  const getDraft = (branch: string, date: string) => {
    const matches = drafts.filter(row => row.input.branchCode === branch && visible.get(row.id)?.has(date));
    if (matches.length !== 1) failure("Selecione um único rascunho editável em cada filial.", date);
    return matches[0];
  };
  for (const date of dateRange(command.startDate, command.endDate)) {
    const origin = getDraft(command.branchCode, date),
      destination = getDraft(command.destinationBranchCode, date);
    if (
      destination.input.employees.some(
        person =>
          person.registration === command.registration &&
          isEscalaPlanningParticipant(person) &&
          person.activeFrom <= date &&
          (!person.activeUntil || date <= person.activeUntil),
      )
    )
      failure("A matrícula já integra a equipe ativa no destino. Confira o cadastro antes de realocar.", date);
    const worker = origin.input.employees.find(person => person.registration === command.registration);
    if (!worker || !isEscalaPlanningParticipant(worker) || date < worker.activeFrom || (worker.activeUntil && date > worker.activeUntil))
      return failure("A matrícula precisa estar incluída e vigente no rascunho de origem.", date);
    // A stale grid cannot establish a new placement. An exact active pair can be
    // edited once its actual saved marks are revalidated, without clearing this flag.
    if (origin.input.needsRegeneration && !editingExisting) failure("Atualize o rascunho de origem antes de conferir o treinamento.", date);
    if (
      [origin, destination].some(row =>
        row.input.trainingTransfers?.some(link => link.registration === command.registration && date >= link.startDate && date <= link.endDate),
      )
    )
      failure("Já existe treinamento desta matrícula nessa data.", date);
    const assignment = byDay(origin.input, worker.id).get(date);
    if (!assignment || assignment.kind === "ABSENCE" || assignment.kind === "DUTY")
      return failure("A origem precisa de horário definido, folga ou feriado salvo; treinamento não substitui afastamento nem inventa horas.", date);
    const key = JSON.stringify([origin.id, destination.id]);
    let edge = edges.get(key);
    if (!edge) {
      edge = {
        origin,
        destination,
        link: {
          id,
          direction: "OUTBOUND",
          peerWorkspaceId: destination.id,
          peerBranchCode: command.destinationBranchCode,
          employeeId: worker.id,
          registration: worker.registration,
          employeeName: worker.name,
          startDate: date,
          endDate: date,
          days: [],
        },
      };
      edges.set(key, edge);
    }
    if (edge.link.employeeId !== worker.id || (edge.link.days.length && addDays(edge.link.endDate, 1) !== date))
      failure("As datas deste par de rascunhos precisam ser contínuas.", date);
    if (assignment.kind === "WORK") {
      if (assignment.locked !== false) failure("Há trabalho protegido na origem. Confira a marcação antes de realocar.", date);
      const shift = origin.input.shifts.find(candidate => candidate.id === assignment.shiftId);
      if (!shift) return failure("O turno registrado na origem não foi encontrado.", date);
      if (!matchesTrainingManualShift(worker, assignment, shift)) failure(trainingManualShiftConflict, date);
      const mark = planTrainingWorkMark(
        [placement],
        { registration: worker.registration, originBranchCode: command.branchCode, employeeId: worker.id },
        { branchCode: command.destinationBranchCode, assignment, shift },
      );
      if (mark.days.some(day => !visible.get(origin.id)?.has(day.date) || !visible.get(destination.id)?.has(day.date)))
        failure("O turno atravessa a fronteira entre rascunhos. Confira a jornada antes de realocar.", date);
      const calendar = applyBranchRestCalendar(applyLocalHolidayCalendar(destination.input));
      if ((usesFixedWeekendProfile(calendar) && mark.days.some(day => dayOfWeek(day.date) >= 5)) || !fitsStoreClosing(shift, storeClosingMinutes(calendar)))
        failure("O horário salvo não cabe no funcionamento da filial de destino.", date);
      const invalid = referenceNotices(
        validateJourney(calendar, workJourney(assignment, shift), undefined, false, {
          person: worker,
          fixedClock: origin.input.shifts.find(candidate => candidate.id === worker.fixedImportedShiftId),
        }),
      ).find(issue => issue.severity === "ERROR");
      if (invalid) failure(invalid.message, invalid.date ?? date);
      const clockLabel = shift.segments
        .filter(segment => segment.kind === "WORK")
        .map(segment => `${escalaDuration(segment.start)}–${escalaDuration(segment.end)}`)
        .join(" / ");
      edge.link.days.push({
        date,
        kind: assignment.kind,
        clockLabel,
        paidMinutes: mark.paidMinutes ?? undefined,
        ...(mark.days.length > 1 ? { overnight: true } : {}),
        previousLocked: assignment.locked,
      });
    } else {
      edge.link.days.push({ date, kind: assignment.kind, previousLocked: assignment.locked });
    }
    edge.link.endDate = date;
  }
  const origins = new Set([...edges.values()].map(edge => edge.origin.id));
  if (![...edges.values()].some(edge => edge.link.days.some(day => day.kind === "WORK")))
    failure("O período precisa incluir pelo menos um dia de trabalho com horário definido.");
  reviewChronology(drafts, command, origins);
  const outgoing = new Map<string, EscalaTrainingTransfer[]>(),
    incoming = new Map<string, EscalaTrainingTransfer[]>();
  for (const { origin, destination, link } of edges.values()) {
    outgoing.set(origin.id, [...(outgoing.get(origin.id) ?? []), link]);
    incoming.set(destination.id, [
      ...(incoming.get(destination.id) ?? []),
      {
        ...link,
        direction: "INBOUND",
        peerWorkspaceId: origin.id,
        peerBranchCode: command.branchCode,
        days: link.days.map(({ previousLocked: _, ...day }) => day),
      },
    ]);
  }
  const plan = drafts.flatMap(draft => {
    const added = [...(outgoing.get(draft.id) ?? []), ...(incoming.get(draft.id) ?? [])];
    if (!added.length) return [];
    const pinned = new Set((outgoing.get(draft.id) ?? []).flatMap(link => link.days.map(day => JSON.stringify([link.employeeId, day.date]))));
    const assignments: EscalaAssignment[] = draft.input.assignments.map(day =>
      pinned.has(JSON.stringify([day.employeeId, day.date])) ? { ...day, locked: true } : day,
    );
    const next = {
      ...draft.input,
      ...(pinned.size ? { coverageBasis: undefined } : {}),
      trainingTransfers: [...(draft.input.trainingTransfers ?? []), ...added],
      assignments,
    };
    if (draft.input.generationBasis && matchesGenerationScenarioBasis(draft.input)) next.generationBasis = generationScenarioBasis(next);
    const parsed = escalaInputSchema.safeParse(next);
    if (!parsed.success) return failure("Os rascunhos atingiram um limite de marcações vinculadas ou possuem um recorte incompatível.");
    return [{ ...draft, input: parsed.data }];
  });
  const updated = new Map(plan.map(item => [item.id, item.input]));
  for (const draft of plan)
    if (origins.has(draft.id)) {
      const peers = drafts.filter(peer => peer.id !== draft.id && peer.input.branchCode === command.branchCode).map(peer => updated.get(peer.id) ?? peer.input);
      const subject = draft.input.employees.find(person => person.registration === command.registration);
      const contextual = publishedPlanningContext(draft.input, peers);
      const issue = trainingJourneyIssues(contextual, peers).find(issue => issue.employeeId === subject?.id) ?? trainingWeeklyIssues(draft.input, peers)[0];
      if (issue) failure(issue.message, issue.date);
    }
  return plan;
}
