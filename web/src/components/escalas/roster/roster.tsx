"use client";

import { defaultEscalaExportMode } from "@/lib/escalas/hours/clock-suggestion";
import { isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";

import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useRosterKeyboard } from "./roster-keyboard";
import tableStyles from "./roster-table.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { dayOfWeek, operationalDates } from "@/lib/escalas/dates";
import { canApproveClosedHolidayRest, ignoresHolidayRestApproval } from "@/lib/escalas/holidays/holiday-rest-approval";
import { planningWeekStartsOn } from "@/lib/escalas/calendar/planning-calendar";
import { missingClosedHolidayAssignments } from "@/lib/escalas/calendar/closed-holiday-assignments";
import { sortHoursEmployees } from "@/lib/escalas/presentation/order";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import { canAssignCatalogShift } from "@/lib/escalas/shift-catalog/reference-choices";
import { buildEscalaSchedule, escalaShiftCodes, type EscalaExportMode } from "@/lib/escalas/presentation/presentation";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { controlClass, Field, panelClass } from "../controls";
import { indexEmployees, searchEmployees } from "../team/employee-search";
import { ShiftSummary } from "./shift-summary";
import { canChangeRosterDay } from "./roster-editor";
import { canStartShiftOnClosedSunday, manualCalendarProtection } from "@/lib/escalas/roster/manual-roster-edit";
import { isCurrentRosterChange, type RosterDay } from "./roster-model";
import { displayDate } from "../workspace/workspace-model";
import { inactiveViewPropsEqual, useActiveSnapshot } from "../shared/view-activity";
import { useRosterFocus } from "./roster-focus";
import { rosterBulkActions } from "./roster-bulk-actions";
import { RosterBulkPanel } from "./roster-bulk-panel";
import { RosterFilters } from "./roster-filters";
import { RosterRestTable } from "./roster-rest-table";
import { RosterHoursTable } from "./roster-hours-table";
import { RosterDayPanel } from "./roster-day-panel";
import { RosterAppendix } from "./roster-appendix";
import { useRosterHolidayWork } from "./use-roster-holiday-work";
import type { BulkSelection, RosterProps } from "./roster-types";
import { Button } from "@/components/ui/button";

export { CellEditor } from "./roster-editor";

const PAGE_SIZE = 20;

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
}: RosterProps) {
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
  const holidayWork = useRosterHolidayWork({
    input,
    access,
    active,
    restOmissions,
    selected,
    hoursOnly,
    canCompleteHolidays,
    published,
    workspaceId,
    revision,
    legacyAbsenceDays,
    changeClosedHolidayRest,
  });
  const { hasHolidayWork, canInspectHolidayRest, selectedHolidayKey, selectedHolidayWork } = holidayWork;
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
  const [undo, setUndo] = useState<{
    previous: EscalaInput;
    applied: EscalaInput;
  } | null>(null);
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
  const selectedHolidayRest =
    selected &&
    canInspectHolidayRest(selectedAssignment) &&
    (ignoresHolidayRestApproval(input, selected.date) || canApproveClosedHolidayRest(input, selected.employeeId, selected.date));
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
        <Button
          type="button"
          className={tableStyles.rosterClockAction}
          disabled={swapDisabled}
          aria-label={`Alterar horário de ${employee.name}`}
          onClick={() => openSchedule(employee, start)}
        >
          Alterar horário
        </Button>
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
  const bulkActions = rosterBulkActions({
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
  });
  const selectedScheduleStart = selected && selectedEmployee ? scheduleStart(selectedEmployee, selected.date) : undefined;
  return (
    <section
      ref={rosterElement}
      className={`${panelClass} ${tableStyles.roster}`}
      aria-label={mode === "hours" ? "Tabela de horários da filial" : "Grade mensal da filial"}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 ref={rosterHeading} id="escala-roster-title" tabIndex={-1} className={`${layoutStyles.areaTitle} ${feedbackStyles.feedbackFocus}`}>
          {mode === "hours" ? "Horários" : mode === "rest" ? "Folgas" : hoursOnly ? "Escala de horários" : "Escala de folgas e horários"}
        </h2>
        {view !== "hours" && displayed.length > 0 && (
          <Button type="button" onClick={calendar.focusCalendar}>
            Ir aos dias da grade
          </Button>
        )}
        {canEditRosterDays && (
          <Button
            type="button"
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
          </Button>
        )}
      </div>
      <p className={textStyles.muted}>
        Filial {input.branchCode} · {input.branchName}. {displayDate(dates[0])} a {displayDate(dates.at(-1) ?? dates[0])}.{" "}
        {fixedWeekend
          ? "As novas propostas seguem folgas fixas aos sábados e domingos."
          : canEditRosterDays
            ? "Selecione um dia para consultar ou ajustar a folga."
            : "Selecione um dia para consultar sua situação."}
        {onSwap && canAssignShift && " Use Alterar horário para definir a partir de que dia ele vale."}
      </p>
      {missingHolidays.length > 0 && !bulk && (
        <div className={layoutStyles.stackSmall}>
          <p className={textStyles.muted}>
            {missingHolidays.length === 1 ? "Há 1 célula vazia em feriado fechado." : `Há ${missingHolidays.length} células vazias em feriados fechados.`} As
            outras marcações não serão alteradas.
          </p>
          <div className={layoutStyles.actions}>
            <Button
              type="button"
              onClick={() => {
                setSelected(null);
                onChange({
                  ...input,
                  assignments: [...input.assignments, ...missingHolidays],
                });
                rosterHeading.current?.focus({ preventScroll: true });
                setNotice("Feriados preenchidos no rascunho, sem recalcular a grade. Confira a confirmação do salvamento.");
              }}
            >
              Preencher feriados fechados
            </Button>
          </div>
        </div>
      )}
      {active && view !== "hours" && (canEditRosterDays || canBulkAbsence) && (
        <RosterBulkPanel
          input={input}
          bulk={bulk}
          bulkBusy={bulkBusy}
          bulkPerson={bulkPerson}
          bulkOperationalErrors={bulkOperationalErrors}
          actions={bulkActions}
          canEditRosterDays={canEditRosterDays}
          canBulkAbsence={canBulkAbsence}
          managedTeam={managedTeam}
          changeAbsence={changeAbsence}
          globalAbsenceChanged={globalAbsenceChanged}
          apply={apply}
          setBulkSelection={setBulkSelection}
          setBulkBusy={setBulkBusy}
          setNotice={setNotice}
          rosterHeading={rosterHeading}
          bulkWorkToggle={bulkWorkToggle}
          bulkAbsenceToggle={bulkAbsenceToggle}
          bulkReviewButton={bulkReviewButton}
          bulkReviewHeading={bulkReviewHeading}
        />
      )}
      <RosterFilters
        input={input}
        mode={mode}
        onModeChange={onModeChange}
        order={order}
        onOrderChange={onOrderChange}
        view={view}
        setLocalMode={setLocalMode}
        hoursOnly={hoursOnly}
        hoursDateField={hoursDateField}
        focused={focused}
        setFocusedId={setFocusedId}
        filter={filter}
        setFilter={setFilter}
        sector={sector}
        setSector={setSector}
        filtersExpanded={filtersExpanded}
        setFiltersExpanded={setFiltersExpanded}
        rosterOptionsId={rosterOptionsId}
        setPage={setPage}
        setSelected={setSelected}
        searchInput={searchInput}
        dates={dates}
        weeks={weeks}
        week={week}
        setWeek={setWeek}
        restDates={restDates}
        matchedCount={matchedCount}
        hasFilters={hasFilters}
        clearFilters={clearFilters}
        restOmissions={restOmissions}
        pages={pages}
        currentPage={currentPage}
        changePage={changePage}
        pageIndicator={pageIndicator}
      />
      {view !== "hours" && displayed.length > 0 && (
        <RosterRestTable
          input={input}
          validation={validation}
          calendar={calendar}
          restDates={restDates}
          displayed={displayed}
          assignments={assignments}
          trainingDays={trainingDays}
          codes={codes}
          scheduleByEmployee={scheduleByEmployee}
          dateIndexes={dateIndexes}
          scheduleAction={scheduleAction}
          canConsultVacation={canConsultVacation}
          vacationOrigin={vacationOrigin}
          setVacationEmployeeId={setVacationEmployeeId}
          holidayWork={holidayWork}
          bulk={bulk}
          toggleBulkDay={bulkActions.toggleBulkDay}
          openEditor={openEditor}
          canEditDay={canEditDay}
          selected={selected}
          visible={visible}
          protectedDates={protectedDates}
          managedTeam={managedTeam}
          administrative={administrative}
        />
      )}
      {view !== "rest" && !bulk && (
        <RosterHoursTable
          mode={mode}
          view={view}
          hoursDateField={hoursDateField}
          displayedHours={displayedHours}
          currentDate={currentDate}
          assignments={assignments}
          trainingDays={trainingDays}
          scheduleByEmployee={scheduleByEmployee}
          dateIndexes={dateIndexes}
          holidayWork={holidayWork}
          canEditDay={canEditDay}
          openEditor={openEditor}
          scheduleStart={scheduleStart}
          scheduleAction={scheduleAction}
          hoursOnly={hoursOnly}
          disabled={disabled}
          onReviewEmployee={onReviewEmployee}
        />
      )}
      <RosterDayPanel
        input={input}
        dates={dates}
        selected={selected}
        selectedEmployee={selectedEmployee}
        selectedAssignment={selectedAssignment}
        selectedHolidayRest={selectedHolidayRest}
        selectedScheduleStart={selectedScheduleStart}
        holidayWork={holidayWork}
        holidayEditorKey={holidayEditorKey}
        holidayHeading={holidayHeading}
        workspaceId={workspaceId}
        revision={revision}
        disabled={disabled}
        published={published}
        workforceSyncRequired={workforceSyncRequired}
        holidayHoursEditDisabled={holidayHoursEditDisabled}
        changeClosedHolidayRest={changeClosedHolidayRest}
        canUnlock={canUnlock}
        canSetFixedRest={canSetFixedRest}
        managedTeam={managedTeam}
        canEditRosterDays={canEditRosterDays}
        dayEditReason={dayEditReason}
        swapDisabled={swapDisabled}
        dedicatedAbsences={dedicatedAbsences}
        editAbsence={editAbsence}
        administrative={administrative}
        legacyAbsenceDays={legacyAbsenceDays}
        changeAbsence={changeAbsence}
        globalAbsenceChanged={globalAbsenceChanged}
        canSwapSelected={canSwapSelected}
        openSchedule={openSchedule}
        closeEditor={closeEditor}
        apply={apply}
      />
      <RosterAppendix
        input={input}
        presentation={presentation}
        hasHolidayWork={hasHolidayWork}
        vacationEmployee={vacationEmployee}
        vacationOrigin={vacationOrigin}
        setVacationEmployeeId={setVacationEmployeeId}
        restDates={restDates}
        setShiftSummaryOpen={setShiftSummaryOpen}
        shiftSummary={shiftSummary}
        onReviewEmployee={onReviewEmployee}
      />
      <p role="status" aria-live="polite" className="text-sm">
        {notice}
      </p>
    </section>
  );
}, inactiveViewPropsEqual);
