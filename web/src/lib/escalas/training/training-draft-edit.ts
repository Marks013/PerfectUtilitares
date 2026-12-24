import { publishedPlanningContext } from "../calendar/continuity";
import { addDays, escalaDuration } from "../dates";
import { EscalaError } from "../errors";
import { generationScenarioBasis, matchesGenerationScenarioBasis } from "../hours/hours-reference";
import type { TurnoCatalogEntryDto } from "../shift-catalog/contracts";
import { fitsTurnoWorkBlockLimit, planningMealContext, turnoClockMealIssue } from "../shift-catalog/domain";
import {
  catalogShiftId,
  manualCatalogShift,
  manualShiftSelectionAt,
  materializeManualShiftOverrides,
  withManualShiftOverride,
} from "../shift-catalog/manual-override";
import { canAssignCatalogShift } from "../shift-catalog/reference-choices";
import { fitsStoreClosing, storeClosingMinutes } from "../hours/store-hours";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { matchesTrainingManualShift } from "./training-assignment-plan";
import type { cancelTrainingDraftPlan } from "./training-draft-cancellation";
import type { TrainingDraft } from "./training-draft-plan";
import type { TrainingPreviewCommand } from "./training-preview";
import type { EscalaAssignment, EscalaEmployee, EscalaShift } from "../types";
import { validateSavedEscala } from "../validation/validation";

type Unlinked = NonNullable<ReturnType<typeof cancelTrainingDraftPlan>>;
type WorkDay = EscalaAssignment & { kind: "WORK" | "OFF" };
type Clock = EscalaShift & { catalogChoice?: TurnoCatalogEntryDto };
type Day = { draft: TrainingDraft; person: EscalaEmployee; assignment: WorkDay; shifts: Clock[] };

const paid = (clock: EscalaShift | undefined) =>
  clock?.segments.reduce((sum, segment) => sum + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0);
const clockLabel = (shift: EscalaShift) =>
  shift.segments
    .filter(part => part.kind !== "BREAK")
    .map(part => `${escalaDuration(part.start)}–${escalaDuration(part.end)}`)
    .join(" / ");
const invalid = (message: string) => new EscalaError(422, "ESCALA_TRAINING_EDIT", message);

function editableDays(period: TrainingPreviewCommand, unlinked: Unlinked, catalog: readonly TurnoCatalogEntryDto[]): Day[] {
  return unlinked.plan
    .filter(draft => draft.input.branchCode === period.branchCode)
    .flatMap(draft => {
      const person = draft.input.employees.find(employee => employee.registration === period.registration);
      if (!person) return [];
      const links = unlinked.plan.filter(peer => peer.input.branchCode === period.destinationBranchCode);
      const workMinutes = new Set(
        draft.input.assignments
          .filter(day => day.employeeId === person.id && day.kind === "WORK" && day.date >= period.startDate && day.date <= period.endDate)
          .map(day => paid(draft.input.shifts.find(shift => shift.id === day.shiftId))),
      );
      const existing = new Map(draft.input.shifts.map(shift => [shift.id, shift]));
      const choices = !canAssignCatalogShift(person)
        ? []
        : catalog.flatMap((entry): Clock[] => {
            if (
              entry.archived ||
              entry.payrollLinkOnly ||
              !fitsTurnoWorkBlockLimit(entry.markings) ||
              turnoClockMealIssue(entry.markings, planningMealContext(draft.input))
            )
              return [];
            const id = catalogShiftId(entry.fromValidator ? "validator" : "catalog", entry.code, entry.markings, draft.input.shifts);
            const clock = manualCatalogShift({
              shiftId: id,
              catalogCode: entry.code,
              markings: entry.markings,
              effectiveFrom: period.startDate,
              effectiveUntil: period.startDate,
            });
            const existingClock = existing.get(id);
            if (
              !workMinutes.has(paid(clock)) ||
              !fitsStoreClosing(clock, storeClosingMinutes(draft.input)) ||
              (existingClock && stableEscalaJson(clock.segments) !== stableEscalaJson(existingClock.segments))
            )
              return [];
            return [{ ...clock, catalogChoice: entry }];
          });
      return draft.input.assignments.flatMap((assignment): Day[] => {
        const { date, kind } = assignment;
        if (
          assignment.employeeId !== person.id ||
          date < period.startDate ||
          date > period.endDate ||
          (kind !== "WORK" && kind !== "OFF") ||
          assignment.locked !== false
        )
          return [];
        const pinnedClock = manualShiftSelectionAt(person, date)?.shiftId ?? person.manualShiftByDate?.[date];
        const allowed = pinnedClock ? [pinnedClock] : [...person.shiftIds, assignment.shiftId];
        const oldMinutes = paid(existing.get(assignment.shiftId ?? ""));
        const shifts: Clock[] = draft.input.shifts.filter(
          clock =>
            allowed.includes(clock.id) &&
            (!person.fixedImportedShiftId || person.fixedImportedShiftId === clock.id || Boolean(pinnedClock)) &&
            (kind !== "WORK" || paid(clock) === oldMinutes) &&
            matchesTrainingManualShift(person, { ...assignment, kind: "WORK", shiftId: clock.id }, clock),
        );
        const seen = new Set(shifts.map(shift => stableEscalaJson(shift.segments)));
        const destination = links.find(peer => peer.input.startDate <= date && peer.input.endDate >= date);
        for (const choice of choices) {
          if (kind === "WORK" && paid(choice) !== oldMinutes) continue;
          if (destination && !fitsStoreClosing(choice, storeClosingMinutes(destination.input))) continue;
          const geometry = stableEscalaJson(choice.segments);
          if (!seen.has(geometry)) {
            shifts.push(choice);
            seen.add(geometry);
          }
        }
        return [{ draft, person, assignment: { ...assignment, kind }, shifts }];
      });
    })
    .sort((left, right) => left.assignment.date.localeCompare(right.assignment.date));
}

export function listTrainingEditDays(command: TrainingPreviewCommand, unlinked: Unlinked, catalog: readonly TurnoCatalogEntryDto[]) {
  return editableDays(command, unlinked, catalog).map(({ assignment, shifts }) => ({
    date: assignment.date,
    kind: assignment.kind,
    currentShiftId: assignment.shiftId,
    shifts: shifts.map(shift => ({ id: shift.id, label: clockLabel(shift) })),
  }));
}

function sourceErrors(draft: TrainingDraft, peers: readonly TrainingDraft[], registration: string) {
  const person = draft.input.employees.find(employee => employee.registration === registration);
  if (!person) throw invalid("A matrícula não está mais no rascunho de origem.");
  const input = publishedPlanningContext(
    draft.input,
    peers.filter(peer => peer.id !== draft.id && peer.input.branchCode === draft.input.branchCode).map(peer => peer.input),
  );
  return validateSavedEscala(input).issues.filter(issue => issue.severity === "ERROR" && issue.employeeId === person.id);
}

/** Work only on in-memory copies. The calling service re-links and commits both grades together. */
export function editUnlinkedTrainingDrafts(
  command: TrainingPreviewCommand,
  unlinked: Unlinked,
  drafts: readonly TrainingDraft[],
  catalog: readonly TurnoCatalogEntryDto[],
) {
  const available = new Map(editableDays(command, unlinked, catalog).map(day => [day.assignment.date, day]));
  const changes = command.changes ?? [];
  const selections = changes.map(change => {
    const day = available.get(change.date);
    if (!day) throw invalid("Essa data está protegida, fora do treinamento ou não permite edição.");
    const shift = change.kind === "WORK" ? day.shifts.find(clock => clock.id === change.shiftId) : undefined;
    if (change.kind === "WORK" && !shift) throw invalid("Escolha um horário permitido para a pessoa nessa data.");
    return { ...day, change, shift };
  });
  const [first] = selections;
  if (!first) throw invalid("Escolha o horário ou as duas datas para trocar a folga.");
  const oldWork = selections.find(entry => entry.assignment.kind === "WORK");
  const newWork = selections.find(entry => entry.change.kind === "WORK");
  if (
    !oldWork ||
    !newWork ||
    (selections.length === 1
      ? first.assignment.kind !== "WORK" || first.change.kind !== "WORK" || first.shift?.id === first.assignment.shiftId
      : selections.length !== 2 || selections.some(entry => entry.assignment.kind === entry.change.kind))
  )
    throw invalid("Altere o horário de um dia trabalhado ou troque uma folga com um dia trabalhado.");
  const beforeMinutes = paid(oldWork.draft.input.shifts.find(clock => clock.id === oldWork.assignment.shiftId));
  if (beforeMinutes === undefined || beforeMinutes !== paid(newWork.shift)) throw invalid("O novo horário precisa manter a duração da jornada já registrada.");

  const withoutLink = new Map(unlinked.plan.map(draft => [draft.id, draft]));
  const baseline = drafts.map(draft => withoutLink.get(draft.id) ?? draft);
  const edited = baseline.map(draft => {
    const local = selections.filter(selection => selection.draft.id === draft.id);
    if (!local.length) return draft;
    const input = {
      ...draft.input,
      assignments: draft.input.assignments.map((assignment): EscalaAssignment => {
        const entry = local.find(item => item.person.id === assignment.employeeId && item.assignment.date === assignment.date);
        if (!entry) return assignment;
        const { shiftId: _, monthlyCarry: _carry, carriedHolidayRest: _holiday, ...saved } = assignment;
        return { ...saved, kind: entry.change.kind, ...(entry.shift ? { shiftId: entry.shift.id } : {}) };
      }),
    };
    for (const { person, assignment, shift } of local) {
      const choice = shift?.catalogChoice;
      if (!choice) continue;
      const date = assignment.date;
      input.employees = input.employees.map(item => {
        if (item.id !== person.id) return item;
        const previous = manualShiftSelectionAt(item, date);
        const updated = withManualShiftOverride(item, {
          shiftId: shift.id,
          catalogCode: choice.code,
          markings: choice.markings,
          effectiveFrom: date,
          effectiveUntil: date,
        });
        // If the user chose to keep the regular clock for future months, a
        // one-day exception at the interval end must not erase that choice.
        if (previous?.continues && previous.effectiveUntil === date && previous.effectiveFrom < date)
          updated.manualShiftOverrides = updated.manualShiftOverrides?.map(interval =>
            interval.shiftId === previous.shiftId && interval.effectiveFrom === previous.effectiveFrom && interval.effectiveUntil === addDays(date, -1)
              ? { ...interval, continues: true }
              : interval,
          );
        return updated;
      });
    }
    const changedPeople = new Set(local.filter(entry => entry.shift?.catalogChoice).map(entry => entry.person.id));
    const materialized = changedPeople.size
      ? materializeManualShiftOverrides({
          ...input,
          employees: input.employees.filter(person => changedPeople.has(person.id)),
        })
      : undefined;
    const employeeById = new Map(materialized?.employees.map(person => [person.id, person]));
    const next = materialized
      ? { ...input, shifts: materialized.shifts, employees: input.employees.map(person => employeeById.get(person.id) ?? person) }
      : input;
    if (draft.input.generationBasis && matchesGenerationScenarioBasis(draft.input)) next.generationBasis = generationScenarioBasis(next);
    return { ...draft, input: next };
  });
  for (const id of new Set(selections.map(selection => selection.draft.id))) {
    const before = baseline.find(draft => draft.id === id),
      after = edited.find(draft => draft.id === id);
    if (!before || !after) throw invalid("Um dos rascunhos mudou. Confira novamente.");
    const key = (issue: { code: string; date?: string; message: string }) => JSON.stringify([issue.code, issue.date, issue.message]);
    const existing = new Set(sourceErrors(before, baseline, command.registration).map(key));
    const introduced = sourceErrors(after, edited, command.registration).find(issue => !existing.has(key(issue)));
    if (introduced) throw invalid(introduced.message);
  }
  return edited;
}
