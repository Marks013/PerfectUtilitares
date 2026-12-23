"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { defaultEscalaExportMode } from "@/lib/escalas/clock-suggestion";
import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { hasFpre136FortyHourWeek } from "@/lib/escalas/imports/fpre136-schedule";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "../access-context";

import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useRosterKeyboard } from "./roster-keyboard";
import styles from "../escalas.module.css";
import filtersStyles from "../plan/planning-controls.module.css";
import { dateRange, dayOfWeek, escalaDuration, operationalDates } from "@/lib/escalas/dates";
import { eligibleHolidayWork, holidayWorkKey, type HolidayWorkCategory, type HolidayWorkEntry } from "@/lib/escalas/holidays/holiday-work-hours";
import { canApproveClosedHolidayRest, type ClosedHolidayRestCommand } from "@/lib/escalas/holidays/holiday-rest-approval";
import { planningWeekStartsOn } from "@/lib/escalas/planning-calendar";
import { holidayLabel, operationalClosedHolidayDates } from "@/lib/escalas/calendar";
import { missingClosedHolidayAssignments } from "@/lib/escalas/closed-holiday-assignments";
import { compareSectors, sortHoursEmployees, type EscalaDisplayOrder } from "@/lib/escalas/order";
import { rosterCellColors, ROSTER_COLOR_LEGEND } from "@/lib/escalas/roster-colors";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import { canAssignCatalogShift } from "@/lib/escalas/shift-catalog/reference-choices";
import { assignmentPresentation, buildEscalaSchedule, escalaShiftCodes, type EscalaExportMode } from "@/lib/escalas/presentation";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaValidation } from "@/lib/escalas/types";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "../controls";
import { indexEmployees, searchEmployees } from "../team/employee-search";
import type { EscalaRecoveryRequest } from "../workspace/recovery-navigation";
import { ShiftSummary } from "./shift-summary";
import { RosterBulkAbsence, RosterCellAbsence } from "../absences/roster-cell-absence";
import { HolidayWorkHours } from "../holidays/holiday-work-hours";
import { canChangeRosterDay, CellEditor, SwapEditor } from "./roster-editor";
import { canStartShiftOnClosedSunday, manualCalendarProtection } from "@/lib/escalas/manual-roster-edit";
import { isCurrentRosterChange, type RosterDay } from "./roster-model";
import { canSelectRosterBulkDay, prepareRosterBulkWork, type RosterBulkMode } from "./roster-bulk-model";
import { VacationAdvisor } from "../absences/vacation-advisor";
import { clock, displayDate, WEEKDAYS } from "../workspace/workspace-model";
import { inactiveViewPropsEqual, useActiveSnapshot } from "../shared/view-activity";
import type { AbsenceCommand } from "../workspace/workspace-team-actions";
import { useRosterFocus } from "./roster-focus";
import { RosterClockSummary } from "./roster-clock-summary";

export { CellEditor } from "./roster-editor";

const PAGE_SIZE = 20;
type BulkSelection = {
  source: EscalaInput;
  mode: RosterBulkMode;
  employeeId?: string;
  dates: string[];
  review?: boolean;
  work?: ReturnType<typeof prepareRosterBulkWork>;
  error?: string;
};

export const Roster = memo(function Roster({
  input: nextInput,
  openEndedAbsenceEmployeeIds,
  validation,
  disabled,
  canUnlock,
  canSetFixedRest,
  managedTeam = false,
  published = false,
  workforceSyncRequired = false,
  onChange,
  mode,
  onModeChange,
  order,
  onOrderChange,
  onReviewEmployee,
  onUndo,
  onSwap,
  swapDisabled,
  hoursDate,
  onHoursDateChange,
  review,
  active = true,
  changeAbsence,
  legacyAbsenceDays,
  absenceEditDisabled = true,
  onGlobalAbsenceChanged,
  workspaceId,
  revision,
  holidayHoursEditDisabled,
  changeClosedHolidayRest,
}: {
  input: EscalaInput;
  validation: EscalaValidation | null;
  disabled: boolean;
  canUnlock: boolean;
  onChange: (input: EscalaInput) => void;
  canSetFixedRest?: boolean;
  managedTeam?: boolean;
  published?: boolean;
  workforceSyncRequired?: boolean;
  openEndedAbsenceEmployeeIds?: readonly string[];
  order?: EscalaDisplayOrder;
  onOrderChange?: (order: EscalaDisplayOrder) => void;
  review?: EscalaRecoveryRequest;
  mode?: EscalaExportMode;
  onModeChange?: (mode: EscalaExportMode) => void;
  onReviewEmployee?: (employeeId: string) => void;
  onUndo?: (previous: EscalaInput, applied: EscalaInput) => Promise<boolean>;
  active?: boolean;
  onSwap?: (employee: EscalaEmployee, effectiveFrom: string) => void;
  swapDisabled?: boolean;
  hoursDate?: string;
  onHoursDateChange?: (date: string) => void;
  changeAbsence?: (command: AbsenceCommand) => Promise<boolean>;
  legacyAbsenceDays?: readonly [employeeId: string, date: string][];
  absenceEditDisabled?: boolean;
  onGlobalAbsenceChanged?: () => void;
  workspaceId?: string;
  revision?: number;
  holidayHoursEditDisabled?: boolean;
  changeClosedHolidayRest?: (command: ClosedHolidayRestCommand) => void;
}) {
  const input = useActiveSnapshot(nextInput, active);
  const restOmissions = useActiveSnapshot(openEndedAbsenceEmployeeIds, active);
  const access = useEscalaClientAccess();
  const administrative = canDisplayEscalaAction(access, "settings.manage", input.branchCode);
  const dedicatedAbsences = Boolean(changeAbsence || onGlobalAbsenceChanged);
  const editAbsence = active && dedicatedAbsences && !absenceEditDisabled;
  const globalAbsenceChanged =
    onGlobalAbsenceChanged &&
    ((message: string) => {
      if (message) setNotice(message);
      onGlobalAbsenceChanged();
    });
  const canAssignShift =
    !published && canDisplayEscalaAction(access, "shift.manage", input.branchCode) && canDisplayEscalaAction(access, "workspace.save", input.branchCode);
  const hoursOnly = input.generationMode === "HOURS_ONLY";
  const fixedWeekend = usesFixedWeekendProfile(input);
  const canEditAttendance =
    canDisplayEscalaAction(access, "schedule.apply", input.branchCode) && canDisplayEscalaAction(access, "workspace.save", input.branchCode);
  const canCompleteHolidays = !disabled && !published && !workforceSyncRequired && canEditAttendance;
  const canEditRosterDays = canCompleteHolidays && !hoursOnly;
  const canBulkAbsence =
    editAbsence &&
    !published &&
    !workforceSyncRequired &&
    (managedTeam ? Boolean(onGlobalAbsenceChanged) : Boolean(changeAbsence)) &&
    canDisplayEscalaAction(access, "workspace.save", input.branchCode) &&
    canDisplayEscalaAction(access, "employee.manage", input.branchCode);
  const dayEditReason = published
    ? "Esta escala está publicada. Reabra um rascunho para mudar horários ou folgas."
    : workforceSyncRequired
      ? "Use “Atualizar somente o necessário” para liberar a edição das marcações."
      : !canEditAttendance
        ? "Sua conta não tem permissão para editar as marcações desta filial."
        : hoursOnly
          ? "Este rascunho é só de horários. Para marcar folgas, use um planejamento que inclua folgas."
          : disabled
            ? "A edição das marcações está indisponível nesta revisão. Confira o aviso do planejamento."
            : undefined;
  const protectedDates = useMemo(() => manualCalendarProtection(input), [input]);
  const missingHolidays = useMemo(() => (active && canCompleteHolidays ? missingClosedHolidayAssignments(input) : []), [active, canCompleteHolidays, input]);
  const canEditDay = (day: EscalaAssignment | undefined, date?: string) =>
    canEditRosterDays && !protectedDates.has(date ?? day?.date ?? "") && canChangeRosterDay(day, administrative, managedTeam);
  const [localMode, setLocalMode] = useState<EscalaExportMode>(() => defaultEscalaExportMode(input, hoursOnly));
  const view = mode ?? (hoursOnly ? "hours" : localMode);
  const [localHoursDate, setLocalHoursDate] = useState("");
  const consultedDate = hoursDate ?? localHoursDate;
  const [week, setWeek] = useState("");
  const [filter, setFilter] = useState("");
  const [sector, setSector] = useState("");
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const rosterOptionsId = useId();
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<RosterDay | null>(null);
  const holidayScope = workspaceId && revision ? `${workspaceId}:${revision}` : "";
  const holidayEligible = useMemo(
    () =>
      new Map(
        eligibleHolidayWork({ input }).flatMap(({ date, employees }) => employees.map(person => [holidayWorkKey(person.id, date), person.category] as const)),
      ),
    [input],
  );
  const hasHolidayWork = holidayEligible.size > 0;
  type HolidayCellEntry = Pick<HolidayWorkEntry, "workedMinutes" | "category">;
  const [holidayData, setHolidayData] = useState<{
    scope: string;
    values: Map<string, HolidayCellEntry>;
    saved: Map<string, HolidayCellEntry | null>;
    denied: Set<string>;
  }>();
  const holidayEntry = (employeeId: string, date: string) =>
    holidayData?.scope === holidayScope ? holidayData.values.get(holidayWorkKey(employeeId, date)) : undefined;
  const holidayDenied = (date: string) => holidayData?.scope === holidayScope && holidayData.denied.has(date);
  useEffect(() => {
    if (!active || !workspaceId || !revision || !hasHolidayWork) return;
    const abort = new AbortController();
    const query = new URLSearchParams({ id: workspaceId, revision: String(revision) });
    void fetch(`/api/escalas/holiday-work-hours?${query}`, { signal: abort.signal, cache: "no-store" })
      .then(async response =>
        response.ok ? ((await response.json()) as { entries?: HolidayWorkEntry[]; days?: { date: string; entryAllowed: boolean }[] }) : null,
      )
      .then(data => {
        if (!abort.signal.aborted && Array.isArray(data?.entries)) {
          setHolidayData(previous => {
            const saved = previous?.scope === holidayScope ? previous.saved : new Map();
            const values = new Map<string, HolidayCellEntry>(data.entries?.map(row => [holidayWorkKey(row.employeeId, row.date), row]));
            for (const [key, entry] of saved)
              if (entry === null) values.delete(key);
              else values.set(key, entry);
            return { scope: holidayScope, values, saved, denied: new Set(data.days?.filter(day => !day.entryAllowed).map(day => day.date)) };
          });
        }
      })
      .catch(() => {
        /* O editor da célula apresenta a falha e permite tentar novamente. */
      });
    return () => abort.abort();
  }, [active, holidayScope, hasHolidayWork, revision, workspaceId]);
  const canOpenHoliday = (employeeId: string, date: string) =>
    Boolean(
      holidayScope &&
        !restOmissions?.includes(employeeId) &&
        holidayEligible.has(holidayWorkKey(employeeId, date)) &&
        (canCompleteHolidays || holidayEntry(employeeId, date)),
    );
  const manageHolidayRest = isEscalaAdministrator(access) && Boolean(changeClosedHolidayRest && holidayScope) && !published;
  const closedHolidayDates = useMemo(() => operationalClosedHolidayDates(input), [input]);
  const legacyAbsences = useMemo(() => new Set(legacyAbsenceDays?.map(([employeeId, date]) => holidayWorkKey(employeeId, date))), [legacyAbsenceDays]);
  const omittedRestPeople = useMemo(() => new Set(restOmissions), [restOmissions]);
  const canInspectHolidayRest = (day?: EscalaAssignment) =>
    active &&
    manageHolidayRest &&
    !hoursOnly &&
    day?.kind === "HOLIDAY" &&
    closedHolidayDates.has(day.date) &&
    !omittedRestPeople.has(day.employeeId) &&
    !legacyAbsences.has(holidayWorkKey(day.employeeId, day.date));
  const selectedHolidayKey = selected ? holidayWorkKey(selected.employeeId, selected.date) : "";
  const selectedHolidayWork = selected && canOpenHoliday(selected.employeeId, selected.date);
  function holidayCellAction(category: HolidayWorkCategory | undefined, date: string, entry?: HolidayCellEntry) {
    const who = (entry?.category ?? category) === "ENC" ? "ENC" : "colaborador";
    return entry ? `Conferir trabalho no feriado · ${who}` : holidayDenied(date) ? "Consultar restrição de lançamento" : `Lançar trabalho no feriado · ${who}`;
  }
  const [bulkSelection, setBulkSelection] = useState<BulkSelection | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [shiftSummaryOpen, setShiftSummaryOpen] = useState(false);
  const bulk =
    active && view !== "hours" && bulkSelection?.source === input && (bulkSelection.mode === "WORK" ? canEditRosterDays : canBulkAbsence)
      ? bulkSelection
      : null;
  const bulkOperationalErrors = bulk?.work?.impact.newErrors.filter(issue => issue.code !== "COVERAGE_DEFICIT") ?? [];
  const bulkPerson = bulk?.employeeId ? input.employees.find(person => person.id === bulk.employeeId) : undefined;
  const [vacationEmployeeId, setVacationEmployeeId] = useState<string | null>(null);
  const vacationOrigin = useRef<HTMLButtonElement | null>(null);
  const rosterElement = useRef<HTMLElement>(null);
  const rosterHeading = useRef<HTMLHeadingElement>(null);
  const pageIndicator = useRef<HTMLSpanElement>(null);
  const calendar = useRosterKeyboard();
  const searchInput = useRef<HTMLInputElement>(null);
  const editorOrigin = useRef<HTMLButtonElement | null>(null);
  const bulkWorkToggle = useRef<HTMLButtonElement>(null);
  const bulkAbsenceToggle = useRef<HTMLButtonElement>(null);
  const bulkReviewButton = useRef<HTMLButtonElement>(null);
  const bulkReviewHeading = useRef<HTMLHeadingElement>(null);
  const focusFrame = useRef(0);
  useEffect(() => () => window.cancelAnimationFrame(focusFrame.current), []);
  const [undo, setUndo] = useState<{ previous: EscalaInput; applied: EscalaInput } | null>(null);
  const [notice, setNotice] = useState("");
  const [focusedId, setFocusedId] = useRosterFocus();
  const shiftSummary = useMemo(() => (active && shiftSummaryOpen ? <ShiftSummary input={input} usedOnly /> : null), [active, input, shiftSummaryOpen]);
  const dates = useMemo(() => operationalDates(input), [input]);
  const visible = useMemo(() => new Set(dates), [dates]);
  useEffect(() => {
    if (!active || view === "hours") setBulkSelection(null);
  }, [active, view]);
  const weeks = useMemo(() => {
    const firstWeekday = planningWeekStartsOn(input) === "SUNDAY" ? 6 : 0;
    const groups: string[][] = [];
    for (const date of dates) {
      if (!groups.length || dayOfWeek(date) === firstWeekday) groups.push([]);
      groups.at(-1)?.push(date);
    }
    return groups;
  }, [dates, input]);
  const restDates = weeks.find(group => group[0] === week) ?? dates;
  const canConsultVacation = active && view !== "hours" && canDisplayEscalaAction(access, "workspace.read", input.branchCode);
  const vacationEmployee = canConsultVacation && vacationEmployeeId ? input.employees.find(employee => employee.id === vacationEmployeeId) : undefined;
  const presentation = useMemo(() => buildEscalaSchedule(input, restOmissions, published), [input, restOmissions, published]);
  const scheduleByEmployee = useMemo(() => new Map(presentation.people.map(person => [person.employee.id, person])), [presentation]);
  const dateIndexes = useMemo(() => new Map(presentation.dates.map((date, index) => [date, index])), [presentation.dates]);
  const currentDate = dates.includes(consultedDate) ? consultedDate : dates[0];
  function selectHoursDate(date: string) {
    if (onHoursDateChange) onHoursDateChange(date);
    else setLocalHoursDate(date);
    setSelected(null);
  }
  const hoursDateField = (
    <Field label="Dia para consultar horários">
      {id => (
        <select id={id} className={controlClass} value={currentDate} onChange={event => selectHoursDate(event.target.value)}>
          {dates.map(date => (
            <option key={date} value={date}>
              {displayDate(date)}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
  const assignments = useMemo(() => new Map(input.assignments.map(day => [`${day.employeeId}:${day.date}`, day])), [input.assignments]);
  const codes = useMemo(() => escalaShiftCodes(input), [input]);
  const trainingDays = useMemo(
    () =>
      new Map(
        (input.trainingTransfers ?? [])
          .filter(link => link.direction === "OUTBOUND")
          .flatMap(link => link.days.map(day => [`${link.employeeId}:${day.date}`, { day, branchCode: link.peerBranchCode }] as const)),
      ),
    [input.trainingTransfers],
  );
  const searchIndex = useMemo(() => indexEmployees(input.employees), [input.employees]);
  const searchMatches = useMemo(() => (filter.trim() ? new Set(searchEmployees(searchIndex, filter).map(person => person.id)) : null), [searchIndex, filter]);
  const focused = focusedId ? input.employees.find(person => person.id === focusedId) : undefined;
  const matches = (person: EscalaInput["employees"][number]) =>
    focused ? person.id === focused.id : (!sector || person.sector === sector) && (!searchMatches || searchMatches.has(person.id));
  const ordered = useMemo(() => sortHoursEmployees(input, order), [input, order]);
  const restByEmployee = useMemo(() => new Map(presentation.restPeople.map(({ employee }) => [employee.id, employee])), [presentation.restPeople]);
  const restRoster = useMemo(
    () =>
      order
        ? ordered.flatMap(({ id }) => {
            const employee = restByEmployee.get(id);
            return employee ? [employee] : [];
          })
        : [...restByEmployee.values()],
    [order, ordered, restByEmployee],
  );
  const hoursRoster = useMemo(
    () => ordered.filter(person => person.planningEnabled !== false && scheduleByEmployee.has(person.id)),
    [ordered, scheduleByEmployee],
  );
  const restEmployees = restRoster.filter(matches);
  const hoursEmployees = hoursRoster.filter(matches);
  const employees = view === "hours" ? hoursEmployees : restEmployees;
  const matchedCount = view === "both" ? new Set([...restEmployees, ...hoursEmployees].map(person => person.id)).size : employees.length;
  const hasFilters = Boolean(focused || sector || filter.trim());
  const pages = Math.max(1, Math.ceil((view === "both" ? Math.max(restEmployees.length, hoursEmployees.length) : employees.length) / PAGE_SIZE));
  const currentPage = Math.min(page, pages - 1);
  const pageStart = currentPage * PAGE_SIZE;
  const displayed = restEmployees.slice(pageStart, pageStart + PAGE_SIZE);
  const displayedHours = hoursEmployees.slice(pageStart, pageStart + PAGE_SIZE);
  const reviewedRequest = useRef(0);
  const showFilter = useRef(false);
  useEffect(() => {
    if (!active || !review || reviewedRequest.current === review.request) return;
    // Um aviso sem pessoa volta a mostrar a equipe toda.
    if (!review.employeeId) {
      reviewedRequest.current = review.request;
      setFocusedId(null);
      return;
    }
    if (!input.employees.some(person => person.id === review.employeeId)) return;
    reviewedRequest.current = review.request;
    editorOrigin.current = null;
    setBulkSelection(null);
    setFilter("");
    setSector("");
    setWeek("");
    setPage(0);
    // Quem veio de um aviso ou botão aparece sozinho na grade, sem os demais em volta.
    setFocusedId(review.employeeId);
    showFilter.current = true;
    const date = review.date && dates.includes(review.date) ? review.date : undefined;
    const openable =
      date &&
      !trainingDays.has(`${review.employeeId}:${date}`) &&
      input.employees.some(person => person.id === review.employeeId && isEscalaPlanningParticipant(person));
    setSelected(openable ? { employeeId: review.employeeId, date } : null);
    if (!date) return;
    if (onHoursDateChange) onHoursDateChange(date);
    else setLocalHoursDate(date);
  }, [review, input.employees, dates, active, onHoursDateChange, trainingDays, setFocusedId]);
  // O editor do dia rola a tela ao abrir; este efeito roda depois dele e deixa o filtro à vista.
  useEffect(() => {
    if (!showFilter.current || !active || !selected) return;
    showFilter.current = false;
    const frame = window.requestAnimationFrame(() => searchInput.current?.scrollIntoView?.({ block: "center" }));
    return () => window.cancelAnimationFrame(frame);
  }, [active, selected]);
  const selectedEmployee =
    selected && dates.includes(selected.date) && !trainingDays.has(`${selected.employeeId}:${selected.date}`)
      ? (restByEmployee.get(selected.employeeId) ?? input.employees.find(person => person.id === selected.employeeId))
      : undefined;
  const selectedAssignment = selected ? assignments.get(`${selected.employeeId}:${selected.date}`) : undefined;
  const selectedHolidayRest = selected && canInspectHolidayRest(selectedAssignment) && canApproveClosedHolidayRest(input, selected.employeeId, selected.date);
  const holidayHeading = useRef<HTMLHeadingElement>(null);
  const holidayEditorKey = selectedHolidayRest || selectedHolidayWork ? selectedHolidayKey : "";
  useEffect(() => {
    if (active && holidayEditorKey) holidayHeading.current?.focus();
  }, [active, holidayEditorKey]);
  const canSwapSelected =
    !fixedWeekend &&
    selectedAssignment !== undefined &&
    (selectedAssignment.kind === "OFF" || selectedAssignment.kind === "WORK" || selectedAssignment.kind === "DUTY") &&
    canEditDay(selectedAssignment);
  const canUndo = useMemo(() => Boolean(undo && isCurrentRosterChange(undo.applied, input)), [undo, input]);
  function openEditor(day: RosterDay, origin: HTMLButtonElement) {
    window.cancelAnimationFrame(focusFrame.current);
    editorOrigin.current = origin;
    setSelected(day);
  }
  function scheduleStart(employee: EscalaEmployee, preferred?: string) {
    if (!onSwap || !canAssignShift || !canAssignCatalogShift(employee)) return;
    const inService = (date: string) =>
      !trainingDays.has(`${employee.id}:${date}`) &&
      (!employee.activeFrom || date >= employee.activeFrom) &&
      (!employee.activeUntil || date <= employee.activeUntil);
    const open = (date: string) => !protectedDates.has(date) && inService(date);
    if (
      preferred &&
      dates.includes(preferred) &&
      inService(preferred) &&
      (!protectedDates.has(preferred) ||
        (canStartShiftOnClosedSunday(input, employee.id, preferred) && dates.some(date => date > preferred && inService(date))))
    )
      return preferred;
    return dates.find(open);
  }
  function openSchedule(employee: EscalaEmployee, date: string) {
    const origin = editorOrigin.current;
    if (selected && origin?.isConnected && rosterElement.current?.contains(origin)) origin.focus({ preventScroll: true });
    setSelected(null);
    onSwap?.(employee, date);
  }
  function scheduleAction(employee: EscalaEmployee, preferred?: string) {
    const start = scheduleStart(employee, preferred);
    return (
      start && (
        <button
          type="button"
          className={`${buttonClass} ${styles.rosterClockAction}`}
          disabled={swapDisabled}
          aria-label={`Alterar horário de ${employee.name}`}
          onClick={() => openSchedule(employee, start)}
        >
          Alterar horário
        </button>
      )
    );
  }
  function clearFilters() {
    setFocusedId(null);
    setFilter("");
    setSector("");
    setPage(0);
    setSelected(null);
    searchInput.current?.focus();
  }
  function changePage(nextPage: number) {
    if (nextPage < 0 || nextPage >= pages || nextPage === currentPage) return;
    window.cancelAnimationFrame(focusFrame.current);
    editorOrigin.current = null;
    setSelected(null);
    setPage(nextPage);
    if (nextPage === 0 || nextPage === pages - 1) pageIndicator.current?.focus({ preventScroll: true });
  }
  function closeEditor() {
    setSelected(null);
    window.cancelAnimationFrame(focusFrame.current);
    focusFrame.current = window.requestAnimationFrame(() => {
      const roster = rosterElement.current;
      if (!roster?.isConnected || roster.closest("[hidden], [inert]") || !roster.getClientRects().length) return;
      const origin = editorOrigin.current;
      editorOrigin.current = null;
      const target =
        origin?.isConnected && roster.contains(origin) && !origin.matches(":disabled") && !origin.closest("[hidden], [inert]") && origin.getClientRects().length
          ? origin
          : rosterHeading.current;
      const scrollRegion = target?.closest<HTMLElement>('[tabindex="0"]');
      const scrollLeft = scrollRegion?.scrollLeft;
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (scrollRegion && scrollLeft !== undefined) scrollRegion.scrollLeft = scrollLeft;
    });
  }
  function apply(next: EscalaInput) {
    if (!canEditRosterDays) return;
    setUndo({ previous: input, applied: next });
    onChange(next);
    closeEditor();
    setNotice("Alteração feita no rascunho. Confira a confirmação do salvamento acima.");
  }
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
  let lastSector = "";
  let lastHoursSector = "";
  const selectedScheduleStart = selected && selectedEmployee ? scheduleStart(selectedEmployee, selected.date) : undefined;
  return (
    <section
      ref={rosterElement}
      className={`${panelClass} ${styles.roster}`}
      aria-label={mode === "hours" ? "Tabela de horários da filial" : "Grade mensal da filial"}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 ref={rosterHeading} id="escala-roster-title" tabIndex={-1} className={`${styles.areaTitle} ${styles.feedbackFocus}`}>
          {mode === "hours" ? "Horários" : mode === "rest" ? "Folgas" : hoursOnly ? "Escala de horários" : "Escala de folgas e horários"}
        </h2>
        {view !== "hours" && displayed.length > 0 && (
          <button type="button" className={buttonClass} onClick={calendar.focusCalendar}>
            Ir aos dias da grade
          </button>
        )}
        {canEditRosterDays && (
          <button
            type="button"
            className={buttonClass}
            disabled={!canUndo}
            onClick={() => {
              if (!undo || !isCurrentRosterChange(undo.applied, input)) return;
              if (onUndo) {
                void onUndo(undo.previous, undo.applied).then(restored => {
                  if (restored) {
                    setUndo(null);
                    setSelected(null);
                    setNotice("Última alteração desfeita e salva. A proposta anterior foi restaurada.");
                  }
                });
                return;
              }
              onChange(undo.previous);
              setUndo(null);
              setSelected(null);
              setNotice("Última alteração desfeita. A proposta anterior foi restaurada.");
            }}
          >
            Desfazer última alteração
          </button>
        )}
      </div>
      <p className={styles.muted}>
        Filial {input.branchCode} · {input.branchName}. {displayDate(dates[0])} a {displayDate(dates.at(-1) ?? dates[0])}.{" "}
        {fixedWeekend
          ? "As novas propostas seguem folgas fixas aos sábados e domingos."
          : canEditRosterDays
            ? "Selecione um dia para consultar ou ajustar a folga."
            : "Selecione um dia para consultar sua situação."}
        {onSwap && canAssignShift && " Use Alterar horário para definir a partir de que dia ele vale."}
      </p>
      {missingHolidays.length > 0 && !bulk && (
        <div className={styles.stackSmall}>
          <p className={styles.muted}>
            {missingHolidays.length === 1 ? "Há 1 célula vazia em feriado fechado." : `Há ${missingHolidays.length} células vazias em feriados fechados.`} As
            outras marcações não serão alteradas.
          </p>
          <div className={styles.actions}>
            <button
              type="button"
              className={buttonClass}
              onClick={() => {
                setSelected(null);
                onChange({ ...input, assignments: [...input.assignments, ...missingHolidays] });
                rosterHeading.current?.focus({ preventScroll: true });
                setNotice("Feriados preenchidos no rascunho, sem recalcular a grade. Confira a confirmação do salvamento.");
              }}
            >
              Preencher feriados fechados
            </button>
          </div>
        </div>
      )}
      {active && view !== "hours" && (canEditRosterDays || canBulkAbsence) && (
        <section className={styles.stackSmall} aria-label="Marcação em lote pela grade" aria-busy={bulkBusy}>
          <div className={styles.actions}>
            {canEditRosterDays && (
              <button
                ref={bulkWorkToggle}
                type="button"
                className={buttonClass}
                disabled={bulkBusy}
                aria-pressed={bulk?.mode === "WORK"}
                onClick={() => startBulk("WORK")}
              >
                Selecionar dias de trabalho
              </button>
            )}
            {canBulkAbsence && (
              <button
                ref={bulkAbsenceToggle}
                type="button"
                className={buttonClass}
                disabled={bulkBusy}
                aria-pressed={bulk?.mode === "ABSENCE"}
                onClick={() => startBulk("ABSENCE")}
              >
                Selecionar dias de afastamento
              </button>
            )}
          </div>
          {bulk && (
            <>
              <p className={styles.muted}>
                {bulk.mode === "WORK"
                  ? "Escolha dias sem marcação ou com folga ainda não fixada para usar o horário vigente do colaborador. Dias protegidos ficam fora da alteração."
                  : "Clique no primeiro e no último dia do afastamento do mesmo colaborador: os dias entre eles, inclusive folgas e feriados, entram no período."}
              </p>
              <p role="status" aria-atomic="true">
                {bulkPerson
                  ? `${bulkPerson.name} · ${bulk.dates.length} ${bulk.dates.length === 1 ? "dia selecionado" : "dias selecionados"}: ${bulk.dates.map(displayDate).join(", ")}.`
                  : "Selecione pelo menos dois dias para um colaborador na grade."}
              </p>
              {bulk.error && (
                <p role="alert" className={styles.errorText}>
                  {bulk.error}
                </p>
              )}
              {!bulk.review && (
                <div className={styles.actions}>
                  <button ref={bulkReviewButton} type="button" className={primaryClass} disabled={bulk.dates.length < 2} onClick={reviewBulk}>
                    Conferir dias selecionados
                  </button>
                  {bulk.dates.length > 0 && (
                    <button type="button" className={buttonClass} onClick={() => resetBulk(true)}>
                      Limpar dias selecionados
                    </button>
                  )}
                  <button type="button" className={buttonClass} onClick={() => resetBulk(false)}>
                    Cancelar seleção
                  </button>
                </div>
              )}
              {bulk.review && (
                <h3 ref={bulkReviewHeading} tabIndex={-1} className={`${styles.sectionTitle} ${styles.feedbackFocus}`}>
                  Confira os dias antes de aplicar
                </h3>
              )}
              {bulk.review && bulk.work && (
                <div className={styles.stackSmall}>
                  {bulk.work.impact.newErrors.length ? (
                    <>
                      <p role="alert" className={styles.errorText}>
                        Não foi possível aplicar estes dias. Confira as pendências da escala antes de tentar novamente.
                      </p>
                      {bulkOperationalErrors.length > 0 && (
                        <ul className={styles.editorIssues}>
                          {bulkOperationalErrors.map(issue => (
                            <li key={JSON.stringify([issue.code, issue.employeeId, issue.date, issue.periodStart, issue.message])}>
                              {issue.date ? `${displayDate(issue.date)} · ` : ""}
                              {issue.message}
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  ) : (
                    <>
                      <p>O rascunho receberá {bulk.work.impact.changedDays} marcações. Os demais dias não serão alterados.</p>
                      <button
                        type="button"
                        className={primaryClass}
                        onClick={() => {
                          if (!bulk.work || bulk.work.impact.newErrors.length || !canEditRosterDays) return;
                          apply(bulk.work.input);
                          setBulkSelection(null);
                        }}
                      >
                        Aplicar trabalho nos dias selecionados
                      </button>
                    </>
                  )}
                </div>
              )}
              {bulk.review && bulk.mode === "ABSENCE" && bulkPerson && (
                <RosterBulkAbsence
                  input={input}
                  person={bulkPerson}
                  dates={bulk.dates}
                  managed={managedTeam}
                  onLocalChange={changeAbsence}
                  onGlobalChange={globalAbsenceChanged}
                  onBusyChange={setBulkBusy}
                  onDone={() => {
                    setBulkSelection(null);
                    rosterHeading.current?.focus({ preventScroll: true });
                    setNotice(
                      managedTeam
                        ? "Afastamento registrado na Base Global. Confira a atualização da equipe neste rascunho."
                        : "Afastamento salvo nos dias selecionados deste rascunho.",
                    );
                  }}
                />
              )}
              {bulk.review && (
                <button
                  type="button"
                  className={buttonClass}
                  disabled={bulkBusy}
                  onClick={() => {
                    if (bulkBusy) return;
                    setBulkSelection({ ...bulk, review: false, work: undefined });
                    focusBulkStep(bulkReviewButton);
                  }}
                >
                  Voltar à seleção
                </button>
              )}
            </>
          )}
        </section>
      )}
      {(!mode || onModeChange) && (
        <div className={filtersStyles.displayOptions}>
          <Field label="Visualização da escala">
            {id => (
              <select
                id={id}
                className={controlClass}
                value={view}
                onChange={event => {
                  const next = event.target.value as EscalaExportMode;
                  setLocalMode(next);
                  onModeChange?.(next);
                }}
              >
                {!hoursOnly && <option value="rest">Somente folgas</option>}
                <option value="hours">Somente horários</option>
                {!hoursOnly && <option value="both">Folgas e horários</option>}
              </select>
            )}
          </Field>
        </div>
      )}
      <fieldset
        id={focused ? "escala-roster-focus" : undefined}
        tabIndex={focused ? -1 : undefined}
        className={`${filtersStyles.rosterFilters} ${styles.rosterFocusTarget}`}
      >
        <legend className="sr-only">Filtros da grade</legend>
        <div className={filtersStyles.rosterFields}>
          <div className={filtersStyles.rosterSearch}>
            <Field label="Buscar nome, matrícula ou cargo">
              {id => (
                <input
                  ref={searchInput}
                  id={id}
                  type="search"
                  value={focused ? `${focused.registration} ${focused.name}` : filter}
                  className={controlClass}
                  onFocus={event => {
                    if (focused) event.target.select();
                  }}
                  onChange={event => {
                    setFocusedId(null);
                    setFilter(event.target.value);
                    setPage(0);
                    setSelected(null);
                  }}
                />
              )}
            </Field>
          </div>
          <button
            type="button"
            className={`${buttonClass} ${filtersStyles.rosterFilterToggle}`}
            aria-expanded={filtersExpanded}
            aria-controls={rosterOptionsId}
            onClick={() => setFiltersExpanded(expanded => !expanded)}
          >
            {sector ? "Filtros (1)" : "Filtros"}
          </button>
          <div id={rosterOptionsId} className={filtersStyles.rosterOptions} data-expanded={filtersExpanded}>
            <Field label="Filtrar setor">
              {id => (
                <select
                  id={id}
                  value={sector}
                  className={controlClass}
                  onChange={event => {
                    setFocusedId(null);
                    setSector(event.target.value);
                    setPage(0);
                    setSelected(null);
                  }}
                >
                  <option value="">Todos os setores</option>
                  {[...new Set(input.employees.filter(person => !isAdministrativeEscalaSector(person.sector)).map(person => person.sector))]
                    .sort(compareSectors)
                    .map(value => (
                      <option key={value} value={value}>
                        {value || "Sem setor informado"}
                      </option>
                    ))}
                </select>
              )}
            </Field>
            {order && onOrderChange && (
              <Field label="Ordenar por">
                {id => (
                  <select
                    id={id}
                    className={controlClass}
                    value={order}
                    onChange={event => {
                      onOrderChange(event.target.value === "name" ? "name" : "schedule");
                      setSelected(null);
                      setPage(0);
                    }}
                  >
                    <option value="schedule">Setor, cargo, horário, nome</option>
                    <option value="name">Setor, nome</option>
                  </select>
                )}
              </Field>
            )}
          </div>
          {mode === "hours" && hoursDateField}
          {mode === "rest" && weeks.length > 1 && (
            <Field label="Semana">
              {id => (
                <select
                  id={id}
                  className={controlClass}
                  value={restDates === dates ? "" : week}
                  onChange={event => {
                    setWeek(event.target.value);
                    setSelected(null);
                  }}
                >
                  <option value="">Período inteiro</option>
                  {weeks.map(group => (
                    <option key={group[0]} value={group[0]}>
                      {displayDate(group[0])} a {displayDate(group.at(-1) ?? group[0])}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
        </div>
        <div className={filtersStyles.rosterResults}>
          <p role="status" className={styles.muted}>
            {matchedCount > 0
              ? `${matchedCount} ${matchedCount === 1 ? "colaborador encontrado" : "colaboradores encontrados"}`
              : hasFilters
                ? "Nenhum colaborador corresponde aos filtros. Ajuste a busca ou limpe os filtros."
                : "Nenhum colaborador nesta visualização."}
          </p>
          {hasFilters && (
            <button type="button" className={buttonClass} onClick={clearFilters}>
              Limpar filtros
            </button>
          )}
        </div>
      </fieldset>
      {view !== "hours" && !!restOmissions?.length && (
        <p className={styles.muted}>Quem tem afastamento sem previsão de retorno não aparece na grade de folgas.</p>
      )}
      {pages > 1 && (
        <nav className={styles.actions} aria-label="Páginas da grade">
          <button type="button" className={buttonClass} disabled={currentPage === 0} onClick={() => changePage(currentPage - 1)}>
            Anterior
          </button>
          <span ref={pageIndicator} tabIndex={-1} role="status" className={`text-sm ${styles.feedbackFocus}`}>
            Página {currentPage + 1} de {pages}
          </span>
          <button type="button" className={buttonClass} disabled={currentPage + 1 === pages} onClick={() => changePage(currentPage + 1)}>
            Próxima
          </button>
        </nav>
      )}
      {view !== "hours" && displayed.length > 0 && (
        <>
          <h3 className={styles.sectionTitle}>Escala de folgas</h3>
          <p className={styles.muted}>Na grade, use as setas para mudar de dia ou pessoa e Enter para abrir o dia.</p>
          <section
            ref={calendar.ref}
            className={styles.rosterScroll}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: The monthly table must remain keyboard-scrollable in read-only mode.
            tabIndex={0}
            aria-label="Grade mensal da equipe, com rolagem horizontal e vertical"
          >
            <table className={styles.rosterTable}>
              <caption className="sr-only">Filial {input.branchCode}. Período exibido. Legenda da grade abaixo da tabela.</caption>
              <thead className={styles.tableHead}>
                <tr className={styles.headerRow}>
                  <th scope="col" className={styles.nameHeading}>
                    Colaborador
                  </th>
                  {restDates.map(date => (
                    <th key={date} scope="col" className={styles.dayHeading} data-sunday={dayOfWeek(date) === 6}>
                      <span className="block">{date.slice(8)}</span>
                      <span className="block text-xs font-normal">{WEEKDAYS[dayOfWeek(date)]}</span>
                      {holidayLabel(input, date) && (
                        <span className="block text-xs" title={holidayLabel(input, date)}>
                          <span aria-hidden="true">Feriado{input.policy.closedDates.includes(date) ? " · fechado" : ""}</span>
                          <span className="sr-only">
                            {holidayLabel(input, date)}
                            {input.policy.closedDates.includes(date) ? ", loja fechada" : ""}
                          </span>
                        </span>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {displayed.flatMap(employee => {
                  const heading = employee.sector !== lastSector;
                  lastSector = employee.sector;
                  const summary = validation?.summaries.find(item => item.employeeId === employee.id);
                  return [
                    ...(heading
                      ? [
                          <tr key={`sector-${employee.sector}`}>
                            <th scope="rowgroup" colSpan={restDates.length + 1} className={styles.sectorHeading}>
                              <span className={styles.sectorName}>{employee.sector || "Sem setor informado"}</span>
                            </th>
                          </tr>,
                        ]
                      : []),
                    <tr key={employee.id}>
                      <th scope="row" className={styles.nameCell}>
                        <span className={styles.personIdentity} title={employee.name}>
                          {employee.registration} - {employee.name}
                        </span>
                        <details className={styles.rosterFacts}>
                          <summary aria-label={`Horários e opções de ${employee.name}`}>Horários e opções</summary>
                          <strong className="block whitespace-normal">{employee.name}</strong>
                          <span className="block text-xs font-normal text-app-muted">{employee.role}</span>
                          <span className="block text-xs font-normal text-app-muted">
                            {employee.scheduleMode === "UNTIMED" || employee.scheduleMode === "MISSING"
                              ? "Folgas planejadas · sem horário fixo"
                              : hasFpre136FortyHourWeek(employee)
                                ? "40h por semana · 8h por dia"
                                : employee.simulationDailyMinutes !== undefined
                                  ? `${clock(employee.simulationDailyMinutes)} por dia · horário reduzido mantido`
                                  : `${employee.weeklyHours}h por semana`}
                          </span>
                          <RosterClockSummary person={scheduleByEmployee.get(employee.id)} />
                          {employee.sourceSchedule && (
                            <details className="font-normal">
                              <summary className="min-h-11 cursor-pointer py-1 text-xs">Horário importado</summary>
                              <p className="max-w-64 whitespace-normal text-xs">
                                {employee.sourceSchedule.code} · {employee.sourceSchedule.description}
                                <br />
                                {employee.sourceSchedule.weekday}
                              </p>
                            </details>
                          )}
                          {summary && (
                            <span className="block text-xs font-normal">
                              {summary.workDays} dias trabalhados · {summary.offDays} folgas
                              {!!summary.holidayOffDays && (
                                <span className="block">
                                  {summary.offDays - summary.holidayOffDays} comuns · {summary.holidayOffDays} em feriado
                                </span>
                              )}
                            </span>
                          )}
                          {employee.planningEnabled === false && (
                            <span className="block text-xs font-normal text-app-danger-text">
                              Não incluído · {employee.planningExclusionReason || "Conferência necessária"}
                            </span>
                          )}
                          {scheduleAction(employee)}
                          {canConsultVacation && (
                            <button
                              type="button"
                              className={styles.vacationAction}
                              aria-haspopup="dialog"
                              aria-label={`Consultar início de férias de ${employee.name}`}
                              onClick={event => {
                                vacationOrigin.current = event.currentTarget;
                                setVacationEmployeeId(employee.id);
                              }}
                            >
                              Consultar início de férias
                            </button>
                          )}
                        </details>
                      </th>
                      {restDates.map(date => {
                        const assignment = assignments.get(`${employee.id}:${date}`);
                        const training = trainingDays.get(`${employee.id}:${date}`);
                        if (training && (training.day.kind === "WORK" || training.day.kind === "DUTY"))
                          return (
                            <td key={date} className={styles.dayCell}>
                              <span className={styles.inactiveCell} title={`Treinamento na filial ${training.branchCode} · ${training.day.clockLabel ?? ""}`}>
                                <span aria-hidden="true">TR</span>
                                <span className="sr-only">
                                  {employee.name}, {displayDate(date)}: treinamento na filial {training.branchCode}.
                                </span>
                              </span>
                            </td>
                          );
                        const label = assignmentPresentation(employee, date, assignment, codes);
                        const code = scheduleByEmployee.get(employee.id)?.cells[dateIndexes.get(date) ?? -1]?.restCode ?? label.code;
                        const mixedHours = code === "T8h" ? 8 : code === "T9h" ? 9 : undefined;
                        const description = mixedHours ? `${label.description}, ${mixedHours} horas de trabalho` : label.description;
                        const holiday = !bulk && canOpenHoliday(employee.id, date);
                        const holidayRest = !bulk && canInspectHolidayRest(assignment);
                        const approvedHolidayRest = assignment?.holidayRestApproved === true;
                        const holidayRecord = holiday ? holidayEntry(employee.id, date) : undefined;
                        const category = holidayRecord?.category === "ENC" ? "ENC" : "T";
                        const holidayDuration = holidayRecord?.workedMinutes != null ? escalaDuration(holidayRecord.workedMinutes) : undefined;
                        const inactive = (employee.activeFrom && date < employee.activeFrom) || (employee.activeUntil && date > employee.activeUntil);
                        const pressed = Boolean(bulk && bulk.employeeId === employee.id && bulk.dates.includes(date));
                        const unavailableInBulk = Boolean(
                          bulk &&
                            (bulk.review ||
                              (bulk.employeeId && bulk.employeeId !== employee.id) ||
                              !canSelectRosterBulkDay({
                                input,
                                person: employee,
                                date,
                                assignment,
                                mode: bulk.mode,
                                visible,
                                protectedDates,
                                managed: managedTeam,
                                administrative,
                              })),
                        );
                        const action = bulk
                          ? unavailableInBulk
                            ? "Indisponível nesta seleção"
                            : "Selecionar para marcação em lote"
                          : holidayRest
                            ? "Conferir feriado e exceção de folga"
                            : holiday
                              ? holidayCellAction(holidayEligible.get(holidayWorkKey(employee.id, date)), date, holidayRecord)
                              : canEditDay(assignment, date)
                                ? "Editar dia"
                                : "Consultar dia";
                        const displayedCode = holiday && !approvedHolidayRest ? "FE" : code;
                        const displayedDescription = holiday && !approvedHolidayRest ? "feriado fechado" : description;
                        const colors = rosterCellColors(holiday && !approvedHolidayRest ? "FE" : label.code, approvedHolidayRest);
                        return (
                          <td key={date} className={styles.dayCell}>
                            {employee.planningEnabled === false || inactive || training || (assignment?.kind === "HOLIDAY" && !holiday && !holidayRest) ? (
                              <span className={styles.inactiveCell} style={colors} title={label.description}>
                                <span aria-hidden="true">{code}</span>
                                <span className="sr-only">
                                  {employee.name}, {displayDate(date)}: {label.description}
                                </span>
                              </span>
                            ) : (
                              <button
                                type="button"
                                data-roster-day={date}
                                tabIndex={-1}
                                onKeyDown={calendar.move}
                                onFocus={event => calendar.select(event.currentTarget)}
                                disabled={unavailableInBulk}
                                onClick={event => {
                                  if (bulk) toggleBulkDay(employee, date, assignment);
                                  else openEditor({ employeeId: employee.id, date }, event.currentTarget);
                                }}
                                className={styles.cellButton}
                                style={colors}
                                data-kind={assignment?.kind ?? "PENDING"}
                                data-code={holiday ? displayedCode : label.code}
                                data-locked={Boolean(assignment?.locked)}
                                title={holiday ? action : description}
                                aria-expanded={bulk ? undefined : selected?.employeeId === employee.id && selected.date === date}
                                aria-pressed={bulk ? pressed : undefined}
                                aria-label={`${employee.name}, ${displayDate(date)}: ${displayedDescription}${holidayRecord ? `, ${category} ${holidayDuration ?? "trabalho registrado"}` : ""}${assignment?.locked ? ", bloqueado" : ""}. ${action}`}
                              >
                                <span>
                                  {pressed ? "✓ " : ""}
                                  {displayedCode}
                                </span>
                                {holidayRecord ? (
                                  <span className="block text-xs">
                                    {category}
                                    {holidayDuration ? ` · ${holidayDuration}` : ""}
                                  </span>
                                ) : (
                                  assignment?.locked && (
                                    <span className="block text-xs" aria-hidden="true">
                                      fixo
                                    </span>
                                  )
                                )}
                              </button>
                            )}
                          </td>
                        );
                      })}
                    </tr>,
                  ];
                })}
              </tbody>
            </table>
          </section>
        </>
      )}
      {view !== "rest" && !bulk && (
        <details aria-labelledby="escala-hours-title" className={styles.disclosure} open={view === "hours" || undefined}>
          <summary id="escala-hours-title" className={styles.disclosureTrigger}>
            Escala de horários
          </summary>
          <div className={`${styles.disclosureBody} ${styles.stackSmall}`}>
            {mode !== "hours" && hoursDateField}
            <p className={styles.muted}>
              Horários deste planejamento na data escolhida. Pausas, folgas, afastamentos, treinamentos e pessoas sem horário fixo não entram na contagem por
              hora.
            </p>
            {displayedHours.length > 0 && (
              <section
                className={styles.tableScroll}
                // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the hours table independently.
                tabIndex={0}
                aria-label="Horários da equipe, com rolagem horizontal"
              >
                <table className={styles.hoursTable}>
                  <caption className="sr-only">
                    Horários da escala em {displayDate(currentDate)}. Usa os mesmos filtros de busca e setor da escala de folgas.
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col" style={{ background: "var(--app-input)", fontWeight: 700, zIndex: 2 }}>
                        Colaborador / função
                      </th>
                      <th scope="col" className="p-2">
                        Horário no dia
                      </th>
                      <th scope="col" className="p-2">
                        Intervalo
                      </th>
                      <th scope="col" className="p-2">
                        Total / situação
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayedHours.flatMap(employee => {
                      const heading = employee.sector !== lastHoursSector;
                      lastHoursSector = employee.sector;
                      const cell = scheduleByEmployee.get(employee.id)?.cells[dateIndexes.get(currentDate) ?? -1];
                      const training = trainingDays.get(`${employee.id}:${currentDate}`);
                      const workingAway = training && (training.day.kind === "WORK" || training.day.kind === "DUTY");
                      const unavailable = cell?.outside || cell?.code === "FE" || cell?.code === "FE*";
                      const holiday = canOpenHoliday(employee.id, currentDate);
                      const holidayRest = canInspectHolidayRest(assignments.get(`${employee.id}:${currentDate}`));
                      const record = holidayEntry(employee.id, currentDate);
                      const action = canEditDay(assignments.get(`${employee.id}:${currentDate}`), currentDate) ? "Editar dia" : "Consultar dia";
                      return [
                        ...(heading
                          ? [
                              <tr key={`hours-sector-${employee.sector}`}>
                                <th scope="rowgroup" colSpan={4} className={styles.sectorHeading}>
                                  {employee.sector || "Sem setor informado"}
                                </th>
                              </tr>,
                            ]
                          : []),
                        <tr key={employee.id} className="border-t border-app-border">
                          <th scope="row">
                            <span className={styles.personIdentity} title={employee.name}>
                              {employee.registration} - {employee.name}
                            </span>
                            <span className="block text-xs">{employee.role}</span>
                            {!training && (
                              <div className={styles.mainActions}>
                                {scheduleAction(employee, currentDate)}
                                {(!unavailable || holiday || holidayRest) && (
                                  <button
                                    type="button"
                                    className={buttonClass}
                                    onClick={event => openEditor({ employeeId: employee.id, date: currentDate }, event.currentTarget)}
                                  >
                                    {holidayRest
                                      ? "Conferir feriado e exceção de folga"
                                      : holiday
                                        ? holidayCellAction(holidayEligible.get(holidayWorkKey(employee.id, currentDate)), currentDate, record)
                                        : action}
                                    <span className="sr-only">
                                      {" "}
                                      · {employee.name}, {displayDate(currentDate)}
                                    </span>
                                  </button>
                                )}
                                {hoursOnly && !disabled && onReviewEmployee && !scheduleStart(employee, currentDate) && (
                                  <button type="button" className={buttonClass} onClick={() => onReviewEmployee(employee.id)}>
                                    Conferir horários do colaborador
                                  </button>
                                )}
                              </div>
                            )}
                          </th>
                          {workingAway ? (
                            <td className="p-2" colSpan={3}>
                              Em treinamento na filial {training.branchCode}
                            </td>
                          ) : (
                            <>
                              <td className="p-2">{cell?.shiftId ? cell.schedule : (cell?.description ?? "Dia ainda sem definição")}</td>
                              <td className="p-2">{cell?.interval}</td>
                              <td className="p-2">
                                <span className="block">
                                  {cell?.daily} · {cell?.code}
                                </span>
                              </td>
                            </>
                          )}
                        </tr>,
                      ];
                    })}
                  </tbody>
                </table>
              </section>
            )}
          </div>
        </details>
      )}
      {selected && selectedEmployee && workspaceId && revision && holidayEditorKey ? (
        <div className={`${panelClass} ${styles.stackSmall}`}>
          <h3 className={styles.sectionTitle} ref={holidayHeading} tabIndex={-1}>
            Feriado fechado · {selectedEmployee.name} · {displayDate(selected.date)}
          </h3>
          {selectedHolidayRest && (
            <div className={styles.stackSmall}>
              <p className={styles.muted}>
                {selectedAssignment?.holidayRestApproved
                  ? "Folga aceita neste feriado para esta pessoa."
                  : "Você pode aceitar a folga neste feriado apenas para esta pessoa. A loja continua fechada e nenhuma hora trabalhada será lançada."}
              </p>
              {holidayEntry(selected.employeeId, selected.date) ? (
                <p role="status" className={styles.muted}>
                  Remova o lançamento de trabalho deste feriado antes de aceitar a folga.
                </p>
              ) : (
                (holidayHoursEditDisabled || workforceSyncRequired) && (
                  <p role="status" className={styles.muted}>
                    Confira a revisão salva e conclua as alterações pendentes antes de mudar a exceção de folga.
                  </p>
                )
              )}
              <button
                type="button"
                className={buttonClass}
                disabled={disabled || holidayHoursEditDisabled || workforceSyncRequired || Boolean(holidayEntry(selected.employeeId, selected.date))}
                onClick={() =>
                  changeClosedHolidayRest?.({ employeeId: selected.employeeId, date: selected.date, approved: !selectedAssignment?.holidayRestApproved })
                }
              >
                {selectedAssignment?.holidayRestApproved ? "Retirar exceção de folga" : "Aceitar folga neste feriado"}
              </button>
            </div>
          )}
          {selectedHolidayWork &&
            (!published && holidayHoursEditDisabled ? (
              <p role="status" className={styles.muted}>
                Salve as alterações da grade antes de lançar as horas do feriado.
              </p>
            ) : (
              <HolidayWorkHours
                key={`${holidayScope}:${selected.employeeId}:${selected.date}`}
                workspaceId={workspaceId}
                revision={revision}
                employeeId={selected.employeeId}
                date={selected.date}
                onSaved={entry => {
                  const key = holidayWorkKey(selected.employeeId, selected.date);
                  setHolidayData(previous => {
                    const current = previous?.scope === holidayScope ? previous : undefined;
                    const values = new Map(current?.values);
                    const saved = new Map(current?.saved);
                    saved.set(key, entry);
                    if (entry === null) values.delete(key);
                    else values.set(key, entry);
                    return { scope: holidayScope, values, saved, denied: current?.denied ?? new Set() };
                  });
                }}
              />
            ))}
          <button type="button" className={buttonClass} onClick={closeEditor}>
            Voltar à grade
          </button>
        </div>
      ) : (
        selected &&
        selectedEmployee && (
          <div className={styles.stackSmall}>
            <CellEditor
              key={`${selected.employeeId}:${selected.date}:${selectedAssignment?.locked}`}
              employee={selectedEmployee}
              date={selected.date}
              assignment={selectedAssignment}
              input={input}
              canUnlock={canUnlock}
              canSetFixedRest={canSetFixedRest}
              managedTeam={managedTeam}
              readOnly={!canEditRosterDays}
              dayEditReason={dayEditReason}
              editScheduleDisabled={swapDisabled}
              dedicatedAbsences={dedicatedAbsences}
              onEditSchedule={selectedScheduleStart === selected.date ? () => openSchedule(selectedEmployee, selected.date) : undefined}
              onCancel={closeEditor}
              onApply={apply}
            />
            {editAbsence && (
              <RosterCellAbsence
                key={`${input.branchCode}:${selected.employeeId}:${selected.date}`}
                input={input}
                person={selectedEmployee}
                date={selected.date}
                assignment={selectedAssignment}
                administrator={administrative}
                managed={managedTeam}
                legacyDays={legacyAbsenceDays}
                onLocalChange={changeAbsence}
                onGlobalChange={globalAbsenceChanged}
              />
            )}
            {canSwapSelected && <SwapEditor key={`${selected.employeeId}:${selected.date}`} input={input} first={selected} dates={dates} onApply={apply} />}
          </div>
        )
      )}
      <details>
        <summary className={styles.disclosureTrigger}>Legenda e calendário</summary>
        <div className={styles.stackSmall}>
          <p className="text-sm">{presentation.legend}</p>
          <p className={styles.muted}>{ROSTER_COLOR_LEGEND}</p>
          {hasHolidayWork && (
            <p className={styles.muted}>
              FE indica feriado fechado. ENC mostra trabalho com horas registradas; T indica trabalho confirmado, sem lançar horário.
            </p>
          )}
          <p className={styles.muted}>{presentation.calendarLabel}</p>
          {presentation.holidayNotes.length > 0 && <p className={styles.muted}>Feriados: {presentation.holidayNotes.join("; ")}</p>}
        </div>
      </details>
      {vacationEmployee && (
        <VacationAdvisor
          key={vacationEmployee.id}
          input={input}
          employee={vacationEmployee}
          initialDate={restDates[0]}
          onClose={() => {
            setVacationEmployeeId(null);
            vacationOrigin.current?.focus();
          }}
        />
      )}
      <details className={styles.disclosure} onToggle={event => setShiftSummaryOpen(event.currentTarget.open)}>
        <summary className={styles.disclosureTrigger}>Turnos utilizados na escala</summary>
        {shiftSummary}
      </details>
      {presentation.excluded.length > 0 && (
        <details className="border-t border-app-border pt-3">
          <summary className={styles.disclosureTrigger}>{presentation.excluded.length} colaborador(es) não incluído(s) — relação separada</summary>
          <ul className="space-y-3 text-sm">
            {presentation.excluded.map(({ employee, code, reason, guidance }) => (
              <li key={employee.id}>
                <p>
                  <strong>
                    {code} · {employee.registration} · {employee.name}
                  </strong>{" "}
                  · {employee.role} · {employee.sector}
                </p>
                <p>Motivo: {reason}</p>
                <p>{guidance}</p>
                {onReviewEmployee && (
                  <button type="button" className={buttonClass} onClick={() => onReviewEmployee(employee.id)}>
                    Conferir colaborador
                  </button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="text-xs text-app-muted">
        As sugestões em massa consideram todos os colaboradores incluídos da filial, inclusive os ocultos pelos filtros. Os dias técnicos adjacentes continuam
        sendo conferidos, sem entrar nos totais mensais.
      </p>
      <p role="status" aria-live="polite" className="text-sm">
        {notice}
      </p>
    </section>
  );
}, inactiveViewPropsEqual);
