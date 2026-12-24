import { clientErrorMessage } from "@/lib/api/client-error-message";
import { dateRange } from "@/lib/escalas/dates";
import type { manualCalendarProtection } from "@/lib/escalas/roster/manual-roster-edit";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { canSelectRosterBulkDay, prepareRosterBulkWork, type RosterBulkMode } from "./roster-bulk-model";
import type { RosterDay } from "./roster-model";
import type { BulkSelection } from "./roster-types";

/** Passos da marcação em lote pela grade: escolher o modo, marcar os dias e conferir. */
export function rosterBulkActions({
  input,
  bulk,
  bulkBusy,
  bulkPerson,
  canEditRosterDays,
  canBulkAbsence,
  visible,
  protectedDates,
  managedTeam,
  administrative,
  setBulkSelection,
  setSelected,
  editorOrigin,
  focusFrame,
  bulkWorkToggle,
  bulkAbsenceToggle,
  bulkReviewHeading,
}: {
  input: EscalaInput;
  bulk: BulkSelection | null;
  bulkBusy: boolean;
  bulkPerson: EscalaEmployee | undefined;
  canEditRosterDays: boolean;
  canBulkAbsence: boolean;
  visible: Set<string>;
  protectedDates: ReturnType<typeof manualCalendarProtection>;
  managedTeam: boolean;
  administrative: boolean;
  setBulkSelection: (next: BulkSelection | null | ((current: BulkSelection | null) => BulkSelection | null)) => void;
  setSelected: (day: RosterDay | null) => void;
  editorOrigin: { current: HTMLButtonElement | null };
  focusFrame: { current: number };
  bulkWorkToggle: { current: HTMLButtonElement | null };
  bulkAbsenceToggle: { current: HTMLButtonElement | null };
  bulkReviewHeading: { current: HTMLHeadingElement | null };
}) {
  function startBulk(mode: RosterBulkMode) {
    if (bulkBusy || (mode === "WORK" ? !canEditRosterDays : !canBulkAbsence)) return;
    window.cancelAnimationFrame(focusFrame.current);
    editorOrigin.current = null;
    setSelected(null);
    setBulkSelection(bulk?.mode === mode ? null : { source: input, mode, dates: [] });
  }
  function resetBulk(keepMode: boolean) {
    if (!bulk || bulkBusy) return;
    (bulk.mode === "WORK" ? bulkWorkToggle : bulkAbsenceToggle).current?.focus();
    setBulkSelection(keepMode ? { source: input, mode: bulk.mode, dates: [] } : null);
  }
  function focusBulkStep(target: { current: HTMLElement | null }) {
    window.cancelAnimationFrame(focusFrame.current);
    focusFrame.current = window.requestAnimationFrame(() => {
      const node = target.current;
      if (node?.isConnected && !node.closest("[hidden], [inert]")) node.focus();
    });
  }
  function toggleBulkDay(person: EscalaEmployee, date: string, assignment?: EscalaAssignment) {
    if (
      !bulk ||
      bulk.review ||
      (bulk.employeeId && bulk.employeeId !== person.id) ||
      !canSelectRosterBulkDay({ input, person, date, assignment, mode: bulk.mode, visible, protectedDates, managed: managedTeam, administrative })
    )
      return;
    setBulkSelection(current => {
      if (!current || current.source !== input || current.mode !== bulk.mode || current.review || (current.employeeId && current.employeeId !== person.id))
        return current;
      const dates = current.dates.includes(date) ? current.dates.filter(day => day !== date) : [...current.dates, date].sort();
      if (current.mode === "ABSENCE" && !current.dates.includes(date) && current.dates.length) {
        // An absence is one continuous period: a second click fills the days in between when all of them may be marked.
        const last = current.dates[current.dates.length - 1];
        const [from, to] = [current.dates[0] < date ? current.dates[0] : date, last > date ? last : date];
        const own = new Map(input.assignments.filter(day => day.employeeId === person.id).map(day => [day.date, day]));
        const range = dateRange(from, to);
        if (
          range.every(day =>
            canSelectRosterBulkDay({
              input,
              person,
              date: day,
              assignment: own.get(day),
              mode: "ABSENCE",
              visible,
              protectedDates,
              managed: managedTeam,
              administrative,
            }),
          )
        ) {
          return { ...current, employeeId: person.id, dates: range, error: undefined };
        }
      }
      return { ...current, employeeId: dates.length ? person.id : undefined, dates, error: undefined };
    });
  }
  function reviewBulk() {
    if (!bulk || !bulkPerson || bulk.review || bulk.dates.length < 2) return;
    try {
      if (bulk.mode === "ABSENCE" && dateRange(bulk.dates[0], bulk.dates[bulk.dates.length - 1]).length !== bulk.dates.length) {
        throw new Error("Para afastamento, selecione um período contínuo. Nenhuma data que você não selecionou será incluída.");
      }
      const work = bulk.mode === "WORK" ? prepareRosterBulkWork(input, bulkPerson.id, bulk.dates) : undefined;
      setBulkSelection({ ...bulk, work, review: true, error: undefined });
      focusBulkStep(bulkReviewHeading);
    } catch (cause) {
      setBulkSelection({ ...bulk, error: clientErrorMessage(cause, "Não foi possível conferir os dias selecionados.") });
    }
  }
  return { startBulk, resetBulk, focusBulkStep, toggleBulkDay, reviewBulk };
}
