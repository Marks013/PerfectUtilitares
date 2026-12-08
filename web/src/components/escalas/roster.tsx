"use client";

import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { hasFpre136FortyHourWeek } from "@/lib/escalas/fpre136-schedule";
import { canDisplayEscalaAction, canReadEscalaCoverage, useEscalaClientAccess } from "./access-context";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import styles from "./escalas.module.css";
import filtersStyles from "./planning-controls.module.css";
import { dateRange, dayOfWeek, operationalDates } from "@/lib/escalas/dates";
import { planningWeekStartsOn } from "@/lib/escalas/planning-calendar";
import { holidayLabel } from "@/lib/escalas/calendar";
import { missingClosedHolidayAssignments } from "@/lib/escalas/closed-holiday-assignments";
import { compareSectors, sortHoursEmployees, type EscalaDisplayOrder } from "@/lib/escalas/order";
import { rosterCellColors, ROSTER_COLOR_LEGEND } from "@/lib/escalas/roster-colors";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest-configuration";
import { canAssignCatalogShift } from "@/lib/escalas/shift-catalog/reference-choices";
import { assignmentPresentation, buildEscalaSchedule, escalaShiftCodes, type EscalaExportMode } from "@/lib/escalas/presentation";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaValidation } from "@/lib/escalas/types";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "./controls";
import { indexEmployees, searchEmployees } from "./employee-search";
import type { EscalaRecoveryRequest } from "./recovery-navigation";
import { ShiftSummary } from "./shift-summary";
import { RosterBulkAbsence, RosterCellAbsence } from "./roster-cell-absence";
import { canChangeRosterDay, CellEditor, SwapEditor } from "./roster-editor";
import { canStartShiftOnClosedSunday, manualCalendarProtection } from "@/lib/escalas/manual-roster-edit";
import { isCurrentRosterChange, rosterCoverageIssues, type RosterDay } from "./roster-model";
import { canSelectRosterBulkDay, prepareRosterBulkWork, type RosterBulkMode } from "./roster-bulk-model";
import { VacationAdvisor } from "./vacation-advisor";
import { clock, displayDate, WEEKDAYS } from "./workspace-model";
import { inactiveViewPropsEqual, useActiveSnapshot } from "./view-activity";
import type { AbsenceCommand } from "./workspace-team-actions";

export { CellEditor } from "./roster-editor";

const PAGE_SIZE = 20;
type BulkSelection = {
  source: EscalaInput; mode: RosterBulkMode; employeeId?: string; dates: string[];
  review?: boolean; work?: ReturnType<typeof prepareRosterBulkWork>; error?: string;
};

export const Roster = memo(function Roster({ input: nextInput, openEndedAbsenceEmployeeIds, validation, disabled, canUnlock, canSetFixedRest, managedTeam = false, published = false, workforceSyncRequired = false, onChange, mode, onModeChange, order, onOrderChange, onReviewEmployee, onReviewCoverage, onUndo, onSwap, swapDisabled, hoursDate, onHoursDateChange, review, active = true, changeAbsence, legacyAbsenceDays, absenceEditDisabled = true, onGlobalAbsenceChanged }: {
  input: EscalaInput; validation: EscalaValidation | null; disabled: boolean; canUnlock: boolean; onChange: (input: EscalaInput) => void;
  canSetFixedRest?: boolean; managedTeam?: boolean; published?: boolean; workforceSyncRequired?: boolean;
  openEndedAbsenceEmployeeIds?: readonly string[];
  order?: EscalaDisplayOrder;
  onOrderChange?: (order: EscalaDisplayOrder) => void;
  review?: EscalaRecoveryRequest; mode?: EscalaExportMode; onModeChange?: (mode: EscalaExportMode) => void; onReviewEmployee?: (employeeId: string) => void; onReviewCoverage?: () => void; onUndo?: (previous: EscalaInput, applied: EscalaInput) => Promise<boolean>; active?: boolean;
  onSwap?: (employee: EscalaEmployee, effectiveFrom: string) => void; swapDisabled?: boolean;
  hoursDate?: string; onHoursDateChange?: (date: string) => void;
  changeAbsence?: (command: AbsenceCommand) => Promise<boolean>;
  legacyAbsenceDays?: readonly [employeeId: string, date: string][];
  absenceEditDisabled?: boolean;
  onGlobalAbsenceChanged?: () => void;
}) {
  const input = useActiveSnapshot(nextInput, active);
  const restOmissions = useActiveSnapshot(openEndedAbsenceEmployeeIds, active);
  const access = useEscalaClientAccess();
  const analytics = canReadEscalaCoverage(access, input.branchCode);
  const administrative = canDisplayEscalaAction(access, "settings.manage", input.branchCode);
  const dedicatedAbsences = Boolean(changeAbsence || onGlobalAbsenceChanged);
  const editAbsence = active && dedicatedAbsences && !absenceEditDisabled;
  const canAssignShift = !published && canDisplayEscalaAction(access, "shift.manage", input.branchCode)
    && canDisplayEscalaAction(access, "workspace.save", input.branchCode);
  const hoursOnly = input.generationMode === "HOURS_ONLY";
  const fixedWeekend = usesFixedWeekendProfile(input);
  const canEditAttendance = canDisplayEscalaAction(access, "schedule.apply", input.branchCode)
    && canDisplayEscalaAction(access, "workspace.save", input.branchCode);
  const canCompleteHolidays = !disabled && !published && !workforceSyncRequired && canEditAttendance;
  const canEditRosterDays = canCompleteHolidays && !hoursOnly;
  const canBulkAbsence = editAbsence && !published && !workforceSyncRequired
    && (managedTeam ? Boolean(onGlobalAbsenceChanged) : Boolean(changeAbsence))
    && canDisplayEscalaAction(access, "workspace.save", input.branchCode)
    && canDisplayEscalaAction(access, "employee.manage", input.branchCode);
  const dayEditReason = published ? "Esta escala está publicada. Reabra um rascunho para mudar horários ou folgas."
    : workforceSyncRequired ? "Use “Atualizar somente o necessário” para liberar a edição das marcações."
    : !canEditAttendance ? "Sua conta não tem permissão para editar as marcações desta filial."
    : hoursOnly ? "Este rascunho é só de horários. Para marcar folgas, use um planejamento que inclua folgas."
    : disabled ? "A edição das marcações está indisponível nesta revisão. Confira o aviso do planejamento." : undefined;
  const protectedDates = useMemo(() => manualCalendarProtection(input), [input]);
  const missingHolidays = useMemo(() => active && canCompleteHolidays ? missingClosedHolidayAssignments(input) : [], [active, canCompleteHolidays, input]);
  const canEditDay = (day: EscalaAssignment | undefined, date?: string) => canEditRosterDays
    && !protectedDates.has(date ?? day?.date ?? "") && canChangeRosterDay(day, administrative, managedTeam);
  const [localMode, setLocalMode] = useState<EscalaExportMode>(() => hoursOnly ? "hours" : input.generationMode === "REST_ONLY" ? "rest" : "both");
  const view = mode ?? (hoursOnly ? "hours" : localMode);
  const [localHoursDate, setLocalHoursDate] = useState("");
  const consultedDate = hoursDate ?? localHoursDate;
  const [week, setWeek] = useState("");
  const [filter, setFilter] = useState("");
  const [sector, setSector] = useState("");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<RosterDay | null>(null);
  const [bulkSelection, setBulkSelection] = useState<BulkSelection | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [shiftSummaryOpen, setShiftSummaryOpen] = useState(false);
  const bulk = active && view !== "hours" && bulkSelection?.source === input
    && (bulkSelection.mode === "WORK" ? canEditRosterDays : canBulkAbsence) ? bulkSelection : null;
  const bulkPerson = bulk?.employeeId ? input.employees.find(person => person.id === bulk.employeeId) : undefined;
  const [vacationEmployeeId, setVacationEmployeeId] = useState<string | null>(null);
  const vacationOrigin = useRef<HTMLButtonElement | null>(null);
  const rosterElement = useRef<HTMLElement>(null);
  const rosterHeading = useRef<HTMLHeadingElement>(null);
  const pageIndicator = useRef<HTMLSpanElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const coverageDetails = useRef<HTMLDetailsElement>(null);
  const editorOrigin = useRef<HTMLButtonElement | null>(null);
  const bulkWorkToggle = useRef<HTMLButtonElement>(null);
  const bulkAbsenceToggle = useRef<HTMLButtonElement>(null);
  const bulkReviewButton = useRef<HTMLButtonElement>(null);
  const bulkReviewHeading = useRef<HTMLHeadingElement>(null);
  const focusFrame = useRef(0);
  useEffect(() => () => window.cancelAnimationFrame(focusFrame.current), []);
  const [undo, setUndo] = useState<{ previous: EscalaInput; applied: EscalaInput } | null>(null);
  const [notice, setNotice] = useState("");
  const shiftSummary = useMemo(() => active && shiftSummaryOpen ? <ShiftSummary input={input} usedOnly /> : null, [active, input, shiftSummaryOpen]);
  const dates = useMemo(() => operationalDates(input), [input]);
  const visible = useMemo(() => new Set(dates), [dates]);
  useEffect(() => { if (!active || view === "hours") setBulkSelection(null); }, [active, view]);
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
  const vacationEmployee = canConsultVacation && vacationEmployeeId
    ? input.employees.find(employee => employee.id === vacationEmployeeId)
    : undefined;
  const presentation = useMemo(() => buildEscalaSchedule(input, restOmissions, published), [input, restOmissions, published]);
  const scheduleByEmployee = useMemo(() => new Map(presentation.people.map((person) => [person.employee.id, person])), [presentation]);
  const dateIndexes = useMemo(() => new Map(presentation.dates.map((date, index) => [date, index])), [presentation.dates]);
  const currentDate = dates.includes(consultedDate) ? consultedDate : dates[0];
  function selectHoursDate(date: string) {
    if (onHoursDateChange) onHoursDateChange(date);
    else setLocalHoursDate(date);
    setSelected(null);
  }
  const assignments = useMemo(() => new Map(input.assignments.map((day) => [`${day.employeeId}:${day.date}`, day])), [input.assignments]);
  const codes = useMemo(() => escalaShiftCodes(input), [input]);
  const coverageCache = useRef<{ input: EscalaInput; dates: string[]; sector: string; value: ReturnType<typeof rosterCoverageIssues> } | null>(null);
  const coverage = useMemo(() => {
    if (!analytics) return [];
    if (active && (coverageCache.current?.input !== input || coverageCache.current.dates !== dates || coverageCache.current.sector !== sector)) coverageCache.current = { input, dates, sector, value: rosterCoverageIssues(input, dates, sector) };
    return coverageCache.current?.value ?? [];
  }, [input, dates, sector, active, analytics]);
  const coverageIndex = useMemo(() => {
    const byDate = new Map<string, { count: number; first: number }>();
    const bySectorAndDate = new Set<string>();
    coverage.forEach((issue, index) => {
      if (!issue.date) return;
      const date = byDate.get(issue.date);
      if (date) date.count++;
      else byDate.set(issue.date, { count: 1, first: index });
      bySectorAndDate.add(`${issue.date}:${issue.sector}`);
    });
    return { byDate, bySectorAndDate };
  }, [coverage]);
  const searchIndex = useMemo(() => indexEmployees(input.employees), [input.employees]);
  const searchMatches = useMemo(() => filter.trim() ? new Set(searchEmployees(searchIndex, filter).map(person => person.id)) : null, [searchIndex, filter]);
  const matches = (person: EscalaInput["employees"][number]) => (!sector || person.sector === sector) && (!searchMatches || searchMatches.has(person.id));
  const ordered = useMemo(() => sortHoursEmployees(input, order), [input, order]);
  const restByEmployee = useMemo(() => new Map(presentation.restPeople.map(({ employee }) => [employee.id, employee])), [presentation.restPeople]);
  const restRoster = useMemo(() => order ? ordered.flatMap(({ id }) => {
    const employee = restByEmployee.get(id);
    return employee ? [employee] : [];
  }) : [...restByEmployee.values()], [order, ordered, restByEmployee]);
  const hoursRoster = useMemo(() => ordered.filter(person => person.planningEnabled !== false && scheduleByEmployee.has(person.id)), [ordered, scheduleByEmployee]);
  const restEmployees = restRoster.filter(matches);
  const hoursEmployees = hoursRoster.filter(matches);
  const employees = view === "hours" ? hoursEmployees : restEmployees;
  const matchedCount = view === "both" ? new Set([...restEmployees, ...hoursEmployees].map(person => person.id)).size : employees.length;
  const hasFilters = Boolean(sector || filter.trim());
  const pages = Math.max(1, Math.ceil((view === "both" ? Math.max(restEmployees.length, hoursEmployees.length) : employees.length) / PAGE_SIZE));
  const currentPage = Math.min(page, pages - 1);
  const pageStart = currentPage * PAGE_SIZE;
  const displayed = restEmployees.slice(pageStart, pageStart + PAGE_SIZE);
  const displayedHours = hoursEmployees.slice(pageStart, pageStart + PAGE_SIZE);
  const reviewedRequest = useRef(0);
  useEffect(() => {
    if (!active || !review?.employeeId || !review.date || reviewedRequest.current === review.request || !input.employees.some(person => person.id === review.employeeId && isEscalaPlanningParticipant(person))) return;
    if (!dates.includes(review.date)) return;
    reviewedRequest.current = review.request;
    editorOrigin.current = null;
    setBulkSelection(null);
    setFilter("");
    setSector("");
    setWeek("");
    const personIndex = (view === "hours" ? hoursRoster : restRoster).findIndex(person => person.id === review.employeeId);
    setPage(Math.floor(Math.max(0, personIndex) / PAGE_SIZE));
    setSelected({ employeeId: review.employeeId, date: review.date });
    if (onHoursDateChange) onHoursDateChange(review.date);
    else setLocalHoursDate(review.date);
  }, [review, input.employees, dates, active, onHoursDateChange, view, restRoster, hoursRoster]);
  const selectedEmployee = selected && dates.includes(selected.date)
    ? restByEmployee.get(selected.employeeId) ?? input.employees.find((person) => person.id === selected.employeeId)
    : undefined;
  const selectedAssignment = selected ? assignments.get(`${selected.employeeId}:${selected.date}`) : undefined;
  const canSwapSelected = !fixedWeekend && selectedAssignment !== undefined
    && (selectedAssignment.kind === "OFF" || selectedAssignment.kind === "WORK" || selectedAssignment.kind === "DUTY")
    && canEditDay(selectedAssignment);
  const canUndo = useMemo(() => Boolean(undo && isCurrentRosterChange(undo.applied, input)), [undo, input]);
  const missingCoverage = !input.demands.some((demand) => !isAdministrativeEscalaSector(demand.sector) && dates.includes(demand.date) && (!sector || demand.sector === sector));
  function openEditor(day: RosterDay, origin: HTMLButtonElement) {
    window.cancelAnimationFrame(focusFrame.current);
    editorOrigin.current = origin;
    setSelected(day);
  }
  function scheduleStart(employee: EscalaEmployee, preferred?: string) {
    if (!onSwap || !canAssignShift || !canAssignCatalogShift(employee)) return;
    const inService = (date: string) => (!employee.activeFrom || date >= employee.activeFrom) && (!employee.activeUntil || date <= employee.activeUntil);
    const open = (date: string) => !protectedDates.has(date) && inService(date);
    if (preferred && dates.includes(preferred) && inService(preferred) && (!protectedDates.has(preferred)
      || canStartShiftOnClosedSunday(input, employee.id, preferred) && dates.some(date => date > preferred && inService(date)))) return preferred;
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
    return start && <button type="button" className={`${buttonClass} ${styles.rosterClockAction}`} disabled={swapDisabled}
      aria-label={`Alterar horário de ${employee.name}`} onClick={() => openSchedule(employee, start)}>Alterar horário</button>;
  }
  function clearFilters() {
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
      const target = origin?.isConnected && roster.contains(origin) && !origin.matches(":disabled")
        && !origin.closest("[hidden], [inert]") && origin.getClientRects().length ? origin : rosterHeading.current;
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
    if (!bulk || bulk.review || bulk.employeeId && bulk.employeeId !== person.id
      || !canSelectRosterBulkDay({ input, person, date, assignment, mode: bulk.mode, visible, protectedDates })) return;
    setBulkSelection(current => {
      if (!current || current.source !== input || current.mode !== bulk.mode || current.review
        || current.employeeId && current.employeeId !== person.id) return current;
      const dates = current.dates.includes(date) ? current.dates.filter(day => day !== date) : [...current.dates, date].sort();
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
      setBulkSelection({ ...bulk, error: cause instanceof Error ? cause.message : "Não foi possível conferir os dias selecionados." });
    }
  }
  let lastSector = "";
  let lastHoursSector = "";
  const selectedScheduleStart = selected && selectedEmployee ? scheduleStart(selectedEmployee, selected.date) : undefined;
  return <section ref={rosterElement} className={`${panelClass} ${styles.roster}`} aria-label={mode === "hours" ? "Tabela de horários da filial" : "Grade mensal da filial"}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 ref={rosterHeading} id="escala-roster-title" tabIndex={-1} className={`${styles.areaTitle} ${styles.feedbackFocus}`}>{mode === "hours" ? "Horários" : mode === "rest" ? "Folgas" : hoursOnly ? "Escala de horários" : "Escala de folgas e horários"}</h2>
      {canEditRosterDays && <button type="button" className={buttonClass} disabled={!canUndo} onClick={() => {
        if (!undo || !isCurrentRosterChange(undo.applied, input)) return;
        if (onUndo) { void onUndo(undo.previous, undo.applied).then(restored => { if (restored) { setUndo(null); setSelected(null); setNotice("Última alteração desfeita e salva. A proposta anterior foi restaurada."); } }); return; }
        onChange(undo.previous); setUndo(null); setSelected(null); setNotice("Última alteração desfeita. A proposta anterior foi restaurada.");
      }}>Desfazer última alteração</button>}
    </div>
    <p className={styles.muted}>Filial {input.branchCode} · {input.branchName}. {displayDate(dates[0])} a {displayDate(dates.at(-1) ?? dates[0])}. {fixedWeekend
      ? "As novas propostas seguem folgas fixas aos sábados e domingos."
      : canEditRosterDays ? "Selecione um dia para consultar ou ajustar a folga." : "Selecione um dia para consultar sua situação."}
      {onSwap && canAssignShift && " Use Alterar horário para definir a partir de que dia ele vale."}</p>
    {missingHolidays.length > 0 && !bulk && <div className={styles.stackSmall}>
      <p className={styles.muted}>{missingHolidays.length === 1 ? "Há 1 célula vazia em feriado fechado." : `Há ${missingHolidays.length} células vazias em feriados fechados.`} As outras marcações não serão alteradas.</p>
      <div className={styles.actions}><button type="button" className={buttonClass} onClick={() => {
        setSelected(null);
        onChange({ ...input, assignments: [...input.assignments, ...missingHolidays] });
        rosterHeading.current?.focus({ preventScroll: true });
        setNotice("Feriados preenchidos no rascunho, sem recalcular a grade. Confira a confirmação do salvamento.");
      }}>Preencher feriados fechados</button></div>
    </div>}
    {active && view !== "hours" && (canEditRosterDays || canBulkAbsence) && <section className={styles.stackSmall} aria-label="Marcação em lote pela grade" aria-busy={bulkBusy}>
      <div className={styles.actions}>
        {canEditRosterDays && <button ref={bulkWorkToggle} type="button" className={buttonClass} disabled={bulkBusy} aria-pressed={bulk?.mode === "WORK"} onClick={() => startBulk("WORK")}>Selecionar dias de trabalho</button>}
        {canBulkAbsence && <button ref={bulkAbsenceToggle} type="button" className={buttonClass} disabled={bulkBusy} aria-pressed={bulk?.mode === "ABSENCE"} onClick={() => startBulk("ABSENCE")}>Selecionar dias de afastamento</button>}
      </div>
      {bulk && <>
        <p className={styles.muted}>{bulk.mode === "WORK" ? "Escolha células ainda sem marcação para usar o horário vigente do colaborador."
          : "Escolha datas consecutivas do mesmo colaborador. Nenhum dia fora da seleção será incluído."} Folgas e dias protegidos ficam fora da alteração.</p>
        <p role="status" aria-atomic="true">{bulkPerson ? `${bulkPerson.name} · ${bulk.dates.length} ${bulk.dates.length === 1 ? "dia selecionado" : "dias selecionados"}: ${bulk.dates.map(displayDate).join(", ")}.`
          : "Selecione pelo menos dois dias para um colaborador na grade."}</p>
        {bulk.error && <p role="alert" className={styles.errorText}>{bulk.error}</p>}
        {!bulk.review && <div className={styles.actions}>
          <button ref={bulkReviewButton} type="button" className={primaryClass} disabled={bulk.dates.length < 2} onClick={reviewBulk}>Conferir dias selecionados</button>
          {bulk.dates.length > 0 && <button type="button" className={buttonClass} onClick={() => resetBulk(true)}>Limpar dias selecionados</button>}
          <button type="button" className={buttonClass} onClick={() => resetBulk(false)}>Cancelar seleção</button>
        </div>}
        {bulk.review && <h3 ref={bulkReviewHeading} tabIndex={-1} className={`${styles.sectionTitle} ${styles.feedbackFocus}`}>Confira os dias antes de aplicar</h3>}
        {bulk.review && bulk.work && <div className={styles.stackSmall}>
          {bulk.work.impact.newErrors.length ? <>
            <p role="alert" className={styles.errorText}>Esta combinação cria conflitos. Nenhum dia foi aplicado.</p>
            <ul className={styles.editorIssues}>{bulk.work.impact.newErrors.filter(issue => analytics
              || (issue.code !== "COVERAGE_DEFICIT" && issue.code !== "ESTIMATED_COVERAGE_GAP")).map(issue =>
              <li key={JSON.stringify([issue.code, issue.employeeId, issue.date, issue.periodStart, issue.message])}>
                {issue.date ? `${displayDate(issue.date)} · ` : ""}{issue.message}
              </li>)}</ul>
          </> : <><p>O rascunho receberá {bulk.work.impact.changedDays} marcações. Os demais dias não serão alterados.</p>
            <button type="button" className={primaryClass} onClick={() => {
              if (!bulk.work || bulk.work.impact.newErrors.length || !canEditRosterDays) return;
              apply(bulk.work.input);
              setBulkSelection(null);
            }}>Aplicar trabalho nos dias selecionados</button></>}
        </div>}
        {bulk.review && bulk.mode === "ABSENCE" && bulkPerson && <RosterBulkAbsence
          input={input} person={bulkPerson} dates={bulk.dates} managed={managedTeam}
          onLocalChange={changeAbsence} onGlobalChange={onGlobalAbsenceChanged} onBusyChange={setBulkBusy} onDone={() => {
            setBulkSelection(null);
            rosterHeading.current?.focus({ preventScroll: true });
            setNotice(managedTeam ? "Afastamento registrado na Base Global. Confira a atualização da equipe neste rascunho."
              : "Afastamento salvo nos dias selecionados deste rascunho.");
          }} />}
        {bulk.review && <button type="button" className={buttonClass} disabled={bulkBusy}
          onClick={() => {
            if (bulkBusy) return;
            setBulkSelection({ ...bulk, review: false, work: undefined });
            focusBulkStep(bulkReviewButton);
          }}>Voltar à seleção</button>}
      </>}
    </section>}
    {(!mode || onModeChange) && <div className={filtersStyles.displayOptions}>
      <Field label="Visualização da escala">{(id) => <select id={id} className={controlClass} value={view} onChange={(event) => { const next = event.target.value as EscalaExportMode; setLocalMode(next); onModeChange?.(next); }}>
        {!hoursOnly && <option value="rest">Somente folgas</option>}<option value="hours">Somente horários</option>{!hoursOnly && <option value="both">Folgas e horários</option>}
      </select>}</Field>
    </div>}
    <fieldset className={filtersStyles.rosterFilters}>
      <legend className="sr-only">Filtros da grade</legend>
      <div className={filtersStyles.rosterFields}>
        <div className={filtersStyles.rosterSearch}>
          <Field label="Buscar nome, matrícula ou cargo">{(id) => <input ref={searchInput} id={id} type="search" value={filter} className={controlClass} onChange={(event) => { setFilter(event.target.value); setPage(0); setSelected(null); }} />}</Field>
        </div>
        <Field label="Filtrar setor">{(id) => <select id={id} value={sector} className={controlClass} onChange={(event) => { setSector(event.target.value); setPage(0); setSelected(null); }}>
          <option value="">Todos os setores</option>
          {[...new Set(input.employees.filter(person => !isAdministrativeEscalaSector(person.sector)).map(person => person.sector))].sort(compareSectors).map((value) => <option key={value} value={value}>{value || "Sem setor informado"}</option>)}
        </select>}</Field>
        {order && onOrderChange && <Field label="Ordenar por">{(id) => <select id={id} className={controlClass} value={order} onChange={(event) => {
          onOrderChange(event.target.value === "name" ? "name" : "schedule");
          setSelected(null);
          setPage(0);
        }}><option value="schedule">Setor, cargo, horário, nome</option><option value="name">Setor, nome</option></select>}</Field>}
        {mode === "hours" && <Field label="Dia para consultar horários">{(id) => <select id={id} className={controlClass} value={currentDate} onChange={(event) => selectHoursDate(event.target.value)}>{dates.map((date) => <option key={date} value={date}>{displayDate(date)}</option>)}</select>}</Field>}
        {mode === "rest" && weeks.length > 1 && <Field label="Semana">{(id) => <select id={id} className={controlClass} value={restDates === dates ? "" : week} onChange={event => { setWeek(event.target.value); setSelected(null); }}>
          <option value="">Período inteiro</option>
          {weeks.map(group => <option key={group[0]} value={group[0]}>{displayDate(group[0])} a {displayDate(group.at(-1) ?? group[0])}</option>)}
        </select>}</Field>}
      </div>
      <div className={filtersStyles.rosterResults}>
        <p role="status" className={styles.muted}>{matchedCount > 0
          ? `${matchedCount} ${matchedCount === 1 ? "colaborador encontrado" : "colaboradores encontrados"}`
          : hasFilters ? "Nenhum colaborador corresponde aos filtros. Ajuste a busca ou limpe os filtros." : "Nenhum colaborador nesta visualização."}</p>
        {hasFilters && <button type="button" className={buttonClass} onClick={clearFilters}>Limpar filtros</button>}
      </div>
    </fieldset>
    {view !== "hours" && !!restOmissions?.length && <p className={styles.muted}>Quem tem afastamento sem previsão de retorno não aparece na grade de folgas.</p>}
    {analytics && (missingCoverage ? <p className={styles.muted}>Cobertura por horário não verificada: a necessidade deste setor ou período ainda não foi informada. Presença diária não equivale a cobertura horária.</p>
      : <p className="text-sm">{coverage.length ? `${coverage.length} faixa(s) de cobertura precisam de conferência. Os dias estão destacados na grade.` : "Nenhuma falta nas faixas de cobertura informadas."} Somente faixas declaradas são verificadas; estimativas não são mínimos confirmados.</p>)}
    {pages > 1 && <nav className={styles.actions} aria-label="Páginas da grade">
      <button type="button" className={buttonClass} disabled={currentPage === 0} onClick={() => changePage(currentPage - 1)}>Anterior</button>
      <span ref={pageIndicator} tabIndex={-1} role="status" className={`text-sm ${styles.feedbackFocus}`}>Página {currentPage + 1} de {pages}</span>
      <button type="button" className={buttonClass} disabled={currentPage + 1 === pages} onClick={() => changePage(currentPage + 1)}>Próxima</button>
    </nav>}
    {view !== "hours" && displayed.length > 0 && <><h3 className={styles.sectionTitle}>Escala de folgas</h3>
    <section className={styles.rosterScroll}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: The monthly table must remain keyboard-scrollable in read-only mode.
      tabIndex={0} aria-label="Grade mensal da equipe, com rolagem horizontal e vertical">
      <table className={styles.rosterTable}>
        <caption className="sr-only">Filial {input.branchCode}. Período exibido. Legenda e cobertura da grade abaixo da tabela.</caption>
        <thead className={styles.tableHead}>
          <tr className={styles.headerRow}>
            <th scope="col" className={styles.nameHeading}>Colaborador</th>
            {restDates.map((date) => {
              const issues = coverageIndex.byDate.get(date)?.count ?? 0;
              return <th key={date} scope="col" className={styles.dayHeading} data-sunday={dayOfWeek(date) === 6}>
                <span className="block">{date.slice(8)}</span><span className="block text-xs font-normal">{WEEKDAYS[dayOfWeek(date)]}</span>
                {holidayLabel(input, date) && <span className="block text-xs" title={holidayLabel(input, date)}><span aria-hidden="true">Feriado{input.policy.closedDates.includes(date) ? " · fechado" : ""}</span><span className="sr-only">{holidayLabel(input, date)}{input.policy.closedDates.includes(date) ? ", loja fechada" : ""}</span></span>}
                {issues > 0 && <a href={`#escala-cobertura-${date}`} className={styles.coverageLink} aria-label={`${displayDate(date)}: ${issues} faixa(s) abaixo da cobertura. Ver detalhes`} onClick={event => {
                  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
                  const details = coverageDetails.current;
                  const item = details?.querySelector<HTMLElement>(`#escala-cobertura-${date}`);
                  if (!details || !item) return;
                  event.preventDefault();
                  details.open = true;
                  item.focus({ preventScroll: true });
                  item.scrollIntoView?.({ block: "nearest" });
                }}>! {issues}</a>}
              </th>;
            })}
          </tr>
        </thead>
        <tbody>{displayed.flatMap((employee) => {
          const heading = employee.sector !== lastSector;
          lastSector = employee.sector;
          const summary = validation?.summaries.find((item) => item.employeeId === employee.id);
          return [
            ...(heading ? [<tr key={`sector-${employee.sector}`}><th scope="rowgroup" colSpan={restDates.length + 1} className={styles.sectorHeading}><span className={styles.sectorName}>{employee.sector || "Sem setor informado"}</span></th></tr>] : []),
            <tr key={employee.id}>
              <th scope="row" className={styles.nameCell}>
                <span className={styles.personIdentity} title={employee.name}>{employee.registration} - {employee.name}</span>
                <span className="block text-xs font-normal text-[color:var(--app-muted)]">{employee.role}</span>
                <details className={styles.rosterFacts}><summary>Consultar horários na escala</summary>
                <span className="block text-xs font-normal text-[color:var(--app-muted)]">{employee.scheduleMode === "UNTIMED" || employee.scheduleMode === "MISSING" ? "Folgas planejadas · sem horário fixo" : hasFpre136FortyHourWeek(employee) ? "40h por semana · 8h por dia" : employee.simulationDailyMinutes !== undefined ? clock(employee.simulationDailyMinutes) + " por dia · horário reduzido mantido" : employee.weeklyHours + "h por semana"}</span>
                <p className="max-w-64 whitespace-normal text-xs">{scheduleByEmployee.get(employee.id)?.proposedVariants.length && (scheduleByEmployee.get(employee.id)?.proposedVariants.length ?? 0) > 1 ? "Varia no mês; consulte os horários" : scheduleByEmployee.get(employee.id)?.proposedSchedule}</p>
                {(scheduleByEmployee.get(employee.id)?.proposedVariants.length ?? 0) > 1 && <details className="font-normal"><summary className="min-h-8 cursor-pointer py-1 text-xs">Ver variação dos horários</summary><ul className="max-w-64 whitespace-normal text-xs">{scheduleByEmployee.get(employee.id)?.proposedVariants.map((variant) => <li key={variant.shiftId}>{variant.code} · {variant.schedule} · dias {variant.dates.map((date) => date.slice(8)).join(", ")}</li>)}</ul></details>}
                {employee.sourceSchedule && <details className="font-normal"><summary className="min-h-8 cursor-pointer py-1 text-xs">Horário importado</summary><p className="max-w-64 whitespace-normal text-xs">{employee.sourceSchedule.code} · {employee.sourceSchedule.description}<br />{employee.sourceSchedule.weekday}</p></details>}
                {summary && <span className="block text-xs font-normal">{summary.workDays} dias trabalhados · {summary.offDays} folgas</span>}
                {employee.planningEnabled === false && <span className="block text-xs font-normal text-[color:var(--app-coral)]">Não incluído · {employee.planningExclusionReason || "Conferência necessária"}</span>}
                </details>
                {scheduleAction(employee)}
                {canConsultVacation && <button type="button" className={styles.vacationAction} aria-haspopup="dialog"
                  aria-label={`Consultar início de férias de ${employee.name}`}
                  onClick={event => { vacationOrigin.current = event.currentTarget; setVacationEmployeeId(employee.id); }}>
                  Consultar início de férias
                </button>}
              </th>
              {restDates.map((date) => {
                const assignment = assignments.get(`${employee.id}:${date}`);
                const label = assignmentPresentation(employee, date, assignment, codes);
                const code = scheduleByEmployee.get(employee.id)?.cells[dateIndexes.get(date) ?? -1]?.restCode ?? label.code;
                const mixedHours = code === "T8h" ? 8 : code === "T9h" ? 9 : undefined;
                const description = mixedHours ? `${label.description}, ${mixedHours} horas de trabalho` : label.description;
                const inactive = (employee.activeFrom && date < employee.activeFrom) || (employee.activeUntil && date > employee.activeUntil);
                const gap = coverageIndex.bySectorAndDate.has(`${date}:${employee.sector}`);
                const pressed = Boolean(bulk && bulk.employeeId === employee.id && bulk.dates.includes(date));
                const unavailableInBulk = Boolean(bulk && (bulk.review || bulk.employeeId && bulk.employeeId !== employee.id
                  || !canSelectRosterBulkDay({ input, person: employee, date, assignment, mode: bulk.mode, visible, protectedDates })));
                const action = bulk ? unavailableInBulk ? "Indisponível nesta seleção" : "Selecionar para marcação em lote"
                  : canEditDay(assignment, date) ? "Editar dia" : "Consultar dia";
                return <td key={date} className={styles.dayCell}>
                  {employee.planningEnabled === false || inactive || assignment?.kind === "HOLIDAY" ? <span className={styles.inactiveCell} style={rosterCellColors(label.code)} title={label.description}><span aria-hidden="true">{code}</span><span className="sr-only">{employee.name}, {displayDate(date)}: {label.description}</span></span>
                    : <button type="button" disabled={unavailableInBulk} onClick={event => {
                      if (bulk) toggleBulkDay(employee, date, assignment);
                      else openEditor({ employeeId: employee.id, date }, event.currentTarget);
                    }}
                      className={styles.cellButton} style={rosterCellColors(label.code)} data-kind={assignment?.kind ?? "PENDING"} data-code={label.code} data-locked={Boolean(assignment?.locked)}
                      title={`${description}${gap ? ". Setor com cobertura a conferir" : ""}`}
                      aria-expanded={bulk ? undefined : selected?.employeeId === employee.id && selected.date === date}
                      aria-pressed={bulk ? pressed : undefined}
                      aria-label={`${employee.name}, ${displayDate(date)}: ${description}${assignment?.locked ? ", bloqueado" : ""}. ${action}`}>
                      <span>{pressed ? "✓ " : ""}{code}</span>{assignment?.locked && <span className="block text-[10px]" aria-hidden="true">fixo</span>}
                    </button>}
                </td>;
              })}
            </tr>,
          ];
        })}</tbody>
      </table>
    </section></>}
    {view !== "rest" && !bulk && <details aria-labelledby="escala-hours-title" className={styles.disclosure} open={view === "hours" || undefined}>
      <summary id="escala-hours-title" className={styles.disclosureTrigger}>Escala de horários</summary>
      <div className={`${styles.disclosureBody} ${styles.stackSmall}`}>
      {mode !== "hours" && <Field label="Dia para consultar horários">{(id) => <select id={id} className={controlClass} value={currentDate} onChange={(event) => selectHoursDate(event.target.value)}>{dates.map((date) => <option key={date} value={date}>{displayDate(date)}</option>)}</select>}</Field>}
      <p className={styles.muted}>Horários deste planejamento na data escolhida. Pausas, folgas, afastamentos e pessoas sem horário fixo não entram na contagem por hora.</p>
      {displayedHours.length > 0 && <section className={styles.tableScroll}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the hours table independently.
        tabIndex={0} aria-label="Horários da equipe, com rolagem horizontal"><table className={styles.hoursTable}><caption className="sr-only">Horários da escala em {displayDate(currentDate)}. Usa os mesmos filtros de busca e setor da escala de folgas.</caption>
        <thead><tr><th scope="col" className={styles.hoursIdentity} style={{ background: "var(--app-input)", fontWeight: 700, zIndex: 2 }}>Colaborador / função</th><th scope="col" className="p-2">Horário no dia</th><th scope="col" className="p-2">Intervalo</th><th scope="col" className="p-2">Total / situação</th></tr></thead>
        <tbody>{displayedHours.flatMap((employee) => {
          const heading = employee.sector !== lastHoursSector; lastHoursSector = employee.sector;
          const cell = scheduleByEmployee.get(employee.id)?.cells[dateIndexes.get(currentDate) ?? -1];
          const unavailable = cell?.code === "FV" || cell?.code === "FE" || cell?.code === "FE*";
          const action = canEditDay(assignments.get(`${employee.id}:${currentDate}`), currentDate) ? "Editar dia" : "Consultar dia";
            return [...(heading ? [<tr key={"hours-sector-" + employee.sector}><th scope="rowgroup" colSpan={4} className={styles.sectorHeading}>{employee.sector || "Sem setor informado"}</th></tr>] : []), <tr key={employee.id} className="border-t border-[color:var(--app-border)]"><th scope="row" className={styles.hoursIdentity}><span className={styles.personIdentity} title={employee.name}>{employee.registration} - {employee.name}</span><span className="block text-xs">{employee.role}</span><div className={styles.mainActions}>
              {scheduleAction(employee, currentDate)}
              {!unavailable && <button type="button" className={buttonClass} onClick={event => openEditor({ employeeId: employee.id, date: currentDate }, event.currentTarget)}>
                {action}<span className="sr-only"> · {employee.name}, {displayDate(currentDate)}</span>
              </button>}
              {hoursOnly && !disabled && onReviewEmployee && !scheduleStart(employee, currentDate) && <button type="button" className={buttonClass} onClick={() => onReviewEmployee(employee.id)}>Conferir horários do colaborador</button>}
            </div></th>
            <td className="p-2">{cell?.shiftId ? cell.schedule : cell?.description ?? "Dia ainda sem definição"}</td><td className="p-2">{cell?.interval}</td><td className="p-2"><span className="block">{cell?.daily} · {cell?.code}</span></td></tr>];
        })}</tbody>
      </table></section>}
      </div>
    </details>}
    {selected && selectedEmployee && <div className={styles.stackSmall}>
      <CellEditor key={`${selected.employeeId}:${selected.date}:${selectedAssignment?.locked}`} employee={selectedEmployee} date={selected.date}
        assignment={selectedAssignment} input={input} canUnlock={canUnlock} canSetFixedRest={canSetFixedRest} managedTeam={managedTeam}
        readOnly={!canEditRosterDays} dayEditReason={dayEditReason} editScheduleDisabled={swapDisabled} dedicatedAbsences={dedicatedAbsences}
        onEditSchedule={selectedScheduleStart === selected.date ? () => openSchedule(selectedEmployee, selected.date) : undefined}
        onCancel={closeEditor} onApply={apply} />
      {editAbsence && <RosterCellAbsence key={`${input.branchCode}:${selected.employeeId}:${selected.date}`}
        input={input} person={selectedEmployee} date={selected.date} assignment={selectedAssignment} administrator={administrative}
        managed={managedTeam} legacyDays={legacyAbsenceDays} onLocalChange={changeAbsence} onGlobalChange={onGlobalAbsenceChanged} />}
      {canSwapSelected && <SwapEditor key={`${selected.employeeId}:${selected.date}`} input={input} first={selected} dates={dates} onApply={apply} />}
    </div>}
    <details>
      <summary className={styles.disclosureTrigger}>Legenda e calendário</summary>
      <div className={styles.stackSmall}>
        <p className="text-sm">{presentation.legend}</p>
        <p className={styles.muted}>{ROSTER_COLOR_LEGEND}</p>
        <p className={styles.muted}>{presentation.calendarLabel}</p>
        {presentation.holidayNotes.length > 0 && <p className={styles.muted}>Feriados: {presentation.holidayNotes.join("; ")}</p>}
      </div>
    </details>
    {vacationEmployee && <VacationAdvisor key={vacationEmployee.id} input={input} employee={vacationEmployee} initialDate={restDates[0]}
      onClose={() => { setVacationEmployeeId(null); vacationOrigin.current?.focus(); }} />}
    <details className={styles.disclosure} onToggle={event => setShiftSummaryOpen(event.currentTarget.open)}>
      <summary className={styles.disclosureTrigger}>Turnos utilizados na escala</summary>{shiftSummary}
    </details>
    {presentation.excluded.length > 0 && <details className="border-t border-[color:var(--app-border)] pt-3"><summary className={styles.disclosureTrigger}>{presentation.excluded.length} colaborador(es) não incluído(s) — relação separada</summary>
      <ul className="space-y-3 text-sm">{presentation.excluded.map(({ employee, code, reason, guidance }) => <li key={employee.id}><p><strong>{code} · {employee.registration} · {employee.name}</strong> · {employee.role} · {employee.sector}</p><p>Motivo: {reason}</p><p>{guidance}</p>{onReviewEmployee && <button type="button" className={buttonClass} onClick={() => onReviewEmployee(employee.id)}>Conferir colaborador</button>}</li>)}</ul>
    </details>}
    <p className="text-xs text-[color:var(--app-muted)]">As sugestões em massa consideram todos os colaboradores incluídos da filial, inclusive os ocultos pelos filtros. Os dias técnicos adjacentes continuam sendo conferidos, sem entrar nos totais mensais.</p>
    <p role="status" aria-live="polite" className="text-sm">{notice}</p>
    {coverage.length > 0 && <details ref={coverageDetails} id="escala-coverage-roster" className={styles.disclosure}><summary className={styles.disclosureTrigger}>Cobertura a conferir ({coverage.length} faixas)</summary><div className={styles.reviewScroller}><ul className={styles.referenceList}>{coverage.map((issue, index) => <li tabIndex={-1} className={styles.feedbackFocus} id={issue.date && index === coverageIndex.byDate.get(issue.date)?.first ? `escala-cobertura-${issue.date}` : undefined} key={JSON.stringify([issue.date, issue.sector, issue.code, issue.message])}><strong>{issue.severity === "ERROR" ? "Mínimo informado" : "Estimativa"}</strong> · {issue.message}</li>)}</ul></div>{onReviewCoverage && <button type="button" className={buttonClass} onClick={onReviewCoverage}>Abrir central de revisão</button>}</details>}
  </section>;
}, inactiveViewPropsEqual);
