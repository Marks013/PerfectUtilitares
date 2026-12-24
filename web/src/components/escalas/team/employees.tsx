"use client";

import { presenceDaysFor } from "@/lib/escalas/hours/clock-control";
import { isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { sortEmployees } from "@/lib/escalas/presentation/order";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { revealRecoveryTarget, type EscalaRecoveryRequest } from "../workspace/recovery-navigation";
import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { indexEmployees, searchEmployees } from "./employee-search";
import { EmployeeEditor } from "./employee-editor";
import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";
import { canAssignCatalogShift } from "@/lib/escalas/shift-catalog/reference-choices";
import { BulkControls } from "../roster/bulk-controls";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import { PersonClock } from "./person-clock";
import { PersonDrawer, TEAM_DRAWER_ID, type PersonTab } from "./person-drawer";
import { HolidayRestToggle, PersonSummary } from "./person-summary";
import { matchesTeamText, TeamFilters, teamSectors } from "./team-filters";
import { TeamList } from "./team-list";
import { matchesTeamFilter, teamRows, type TeamFilter, type TeamRow } from "./team-table-model";
import { type BaseTeam, WorkforceRecord } from "../workforce/workforce-record";
import { NewPerson } from "./new-person";
import { panelClass } from "../controls";
import { newEmployee } from "../workspace/workspace-model";
import { stableEscalaJson } from "@/lib/escalas/policy/operational-input-policy";
import { Button } from "@/components/ui/button";

export function Employees({
  input,
  disabled,
  onChange,
  review,
  renderSwap,
  onRemoveEmployee,
  managedTeam = false,
  swapDisabled = false,
  onStandingHolidayRest,
  onStandingHolidayRestAll,
  standingHolidayRestDisabled = true,
  base,
  headerAction,
}: {
  input: EscalaInput;
  disabled: boolean;
  onChange: (input: EscalaInput) => void;
  review?: EscalaRecoveryRequest;
  /** Troca de horário só nesta escala; `done` fecha a ficha depois de salvar ou desistir. */
  renderSwap?: (employee: EscalaEmployee, done: () => void) => ReactNode;
  onRemoveEmployee?: (employeeId: string) => Promise<boolean>;
  managedTeam?: boolean;
  swapDisabled?: boolean;
  /** Administrator-only standing decision: closed holidays stay confirmed as rest for this person until turned off. */
  onStandingHolidayRest?: (command: { employeeId: string; enabled: boolean }) => void;
  /** Same decision for the selected people, or for the whole team when no ids are sent. */
  onStandingHolidayRestAll?: (enabled: boolean, employeeIds?: string[]) => void;
  standingHolidayRestDisabled?: boolean;
  /** Base Global da filial: com ela a ficha lateral edita cadastro, afastamentos e desligamento. */
  base?: BaseTeam;
  /** Ação do planejamento mostrada junto de “Incluir pessoa”. */
  headerAction?: ReactNode;
}) {
  const access = useEscalaClientAccess();
  const administrative = canDisplayEscalaAction(access, "settings.manage", input.branchCode);
  const canChangeTeam =
    canDisplayEscalaAction(access, "employee.manage", input.branchCode) && canDisplayEscalaAction(access, "workspace.save", input.branchCode);
  const canManage = !disabled && canChangeTeam;
  const managedRests = managedTeam && !administrative && input.generationMode !== "HOURS_ONLY" && !usesFixedWeekendProfile(input);
  const managedReadOnly = managedTeam && !administrative && !managedRests;
  const showRemoval = !managedTeam && (administrative || (Boolean(onRemoveEmployee) && canChangeTeam));
  const [open, setOpen] = useState<{ registration: string; tab: PersonTab; draft?: EscalaEmployee; readOnly?: boolean } | null>(null);
  const [filter, setFilter] = useState<TeamFilter>("all");
  const [sector, setSector] = useState("");
  const editTrigger = useRef<HTMLButtonElement | null>(null);
  const returnFromEditor = useRef(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [removalStatus, setRemovalStatus] = useState<"idle" | "saving" | "failed">("idle");
  const removalInFlight = useRef(false);
  const removalTrigger = useRef<HTMLElement | null>(null);
  const removalHeading = useRef<HTMLHeadingElement>(null);
  const removalTitle = useId();
  const [search, setSearch] = useState("");
  const reviewedRequest = useRef(0);
  // Só a ficha aberta por uma pendência rola até o cadastro; aberta por um botão, começa no topo, com a "Jornada" à vista.
  const reviewing = useRef(false);
  useEffect(() => {
    if (removing) removalHeading.current?.focus();
  }, [removing]);
  useEffect(() => {
    if (!canManage || !review?.employeeId || reviewedRequest.current === review.request) return;
    const employee = input.employees.find(person => person.id === review.employeeId);
    if (!employee) return;
    reviewedRequest.current = review.request;
    reviewing.current = true;
    editTrigger.current = null;
    returnFromEditor.current = false;
    setSearch("");
    setOpen({ registration: employee.registration, tab: base ? "settings" : "record", draft: employee });
  }, [base, canManage, input.employees, review]);
  const searchInput = useRef<HTMLInputElement>(null);
  const editorTab: PersonTab = base ? "settings" : "record";
  const editorId = open?.tab === editorTab ? open.draft?.id : undefined;
  useEffect(() => {
    if (editorId) {
      if (!base || reviewing.current) revealRecoveryTarget("team", document, { employeeId: editorId });
    } else if (!open && returnFromEditor.current) {
      returnFromEditor.current = false;
      const trigger = editTrigger.current;
      editTrigger.current = null;
      (trigger?.isConnected && !trigger.disabled && !trigger.closest("[hidden], [inert]") ? trigger : searchInput.current)?.focus();
    }
  }, [base, editorId, open]);
  const employeeIndex = useMemo(() => indexEmployees(sortEmployees(input.employees)), [input.employees]);
  const rows = useMemo(() => teamRows(input, base?.snapshot), [input, base?.snapshot]);
  const found = useMemo(() => {
    const matches = new Set(searchEmployees(employeeIndex, search).map(person => person.registration));
    return rows.filter(row => (row.employee ? matches.has(row.registration) : matchesTeamText(row, search)) && (!sector || row.sector === sector));
  }, [employeeIndex, rows, search, sector]);
  const shown = found.filter(row => matchesTeamFilter(row, filter));
  const total = rows.filter(row => matchesTeamFilter(row, "all")).length;
  const teamSize = input.employees.length;
  const removingEmployee = showRemoval ? input.employees.find(employee => employee.id === removing) : undefined;
  const protectedRemoval =
    removingEmployee &&
    input.assignments.some(
      day =>
        day.employeeId === removingEmployee.id &&
        (onRemoveEmployee ? day.locked !== false || day.kind === "ABSENCE" || day.kind === "HOLIDAY" : day.locked === true),
    );
  const removalPending = removalStatus === "saving";

  function openDrawer(registration: string, tab: PersonTab, trigger: HTMLButtonElement | null, draft?: EscalaEmployee, readOnly?: boolean) {
    editTrigger.current = trigger;
    returnFromEditor.current = false;
    reviewing.current = false;
    base?.setNotice("");
    setOpen({ registration, tab, draft, readOnly });
  }

  function closeDrawer() {
    returnFromEditor.current = true;
    setOpen(null);
  }

  function startRemoval(employee: EscalaEmployee) {
    if (!canManage || !showRemoval || removalInFlight.current) return;
    removalTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setRemovalStatus("idle");
    setRemoving(employee.id);
  }

  function cancelRemoval() {
    if (removalInFlight.current) return;
    setRemoving(null);
    setRemovalStatus("idle");
    removalTrigger.current?.focus();
  }

  async function confirmRemoval() {
    if (!removingEmployee || !canManage || protectedRemoval || removalInFlight.current) return;
    const employeeId = removingEmployee.id;
    if (onRemoveEmployee) {
      removalInFlight.current = true;
      setRemovalStatus("saving");
      try {
        if (!(await onRemoveEmployee(employeeId))) {
          setRemovalStatus("failed");
          return;
        }
      } catch {
        setRemovalStatus("failed");
        return;
      } finally {
        removalInFlight.current = false;
      }
    } else {
      onChange({
        ...input,
        employees: input.employees.filter(person => person.id !== employeeId),
        assignments: input.assignments.filter(day => day.employeeId !== employeeId),
      });
    }
    setRemoving(null);
    setRemovalStatus("idle");
    searchInput.current?.focus();
  }

  function actions(row: TeamRow) {
    const { employee, name, registration } = row;
    const hidden = (text: string) => <span className="sr-only">{text}</span>;
    const button = (label: string, tab: PersonTab, suffix: string, draft?: EscalaEmployee) => (
      <Button
        type="button"
        aria-controls={open?.registration === registration ? TEAM_DRAWER_ID : undefined}
        aria-haspopup="dialog"
        disabled={!canManage}
        onClick={event => openDrawer(registration, tab, event.currentTarget, draft)}
      >
        {label}
        {hidden(suffix)}
      </Button>
    );
    // Sem permissão ou em escala publicada a ficha continua disponível para consulta.
    const view = !canManage && (
      <Button
        type="button"
        aria-haspopup="dialog"
        aria-controls={open?.registration === registration ? TEAM_DRAWER_ID : undefined}
        onClick={event => openDrawer(registration, "record", event.currentTarget, employee, true)}
      >
        Ver ficha{hidden(` de ${name}`)}
      </Button>
    );
    if (!employee) return view || button("Ver ficha", "record", ` de ${name}`);
    return (
      <>
        {view}
        {base
          ? button("Editar", "record", ` cadastro de ${name}`, employee)
          : button(managedReadOnly ? "Consultar cadastro" : managedRests ? "Ajustar folgas semanais" : "Editar", "record", ` ${name}`, employee)}
        {((renderSwap && canAssignCatalogShift(employee)) || (base && !row.dismissed)) && (
          <Button
            type="button"
            aria-label={`Alterar horário de ${name}`}
            aria-haspopup="dialog"
            disabled={!base && swapDisabled}
            onClick={event => openDrawer(registration, "clock", event.currentTarget, employee)}
          >
            Horário
          </Button>
        )}
        {base && !row.dismissed && button("Afastar", "absences", ` ${name}`, employee)}
        {(base || (onStandingHolidayRest && administrative && isEscalaPlanningParticipant(employee))) && button("Configurar", "settings", ` ${name}`, employee)}
        {base && !row.dismissed && button("Demitir", "dismissal", ` ${name}`, employee)}
        {showRemoval && (
          <Button
            type="button"
            disabled={!canManage || removalPending || (!onRemoveEmployee && input.assignments.some(day => day.employeeId === employee.id && day.locked))}
            onClick={() => startRemoval(employee)}
          >
            Remover<span className="sr-only"> {name} da proposta</span>
          </Button>
        )}
      </>
    );
  }

  const current = open ? input.employees.find(person => (open.draft ? person.id === open.draft.id : person.registration === open.registration)) : undefined;
  const subject = current ?? open?.draft;
  const listed = Boolean(current);
  const row = open ? rows.find(item => item.registration === open.registration) : undefined;

  const editor = (employee: EscalaEmployee) => (
    <fieldset disabled={!canManage}>
      <EmployeeEditor
        // A liberação de feriado é salva pelo próprio botão: não pode descartar o que está sendo digitado.
        key={stableEscalaJson({ ...employee, holidayRestStanding: false })}
        employee={employee}
        input={input}
        managedTeam={managedTeam}
        onOpenCatalog={!swapDisabled && renderSwap && canAssignCatalogShift(employee) ? () => setOpen(value => value && { ...value, tab: "clock" }) : undefined}
        onCancel={closeDrawer}
        onSave={edited => {
          if (!canManage) return;
          const previous = input.employees.find(item => item.id === edited.id);
          const { holidayRestStanding: _stale, ...rest } = edited;
          const saved: EscalaEmployee = previous?.holidayRestStanding ? { ...rest, holidayRestStanding: true } : rest;
          const assignments = administrative ? presenceDaysFor(input, saved) : input.assignments;
          // Reapplying the form without a change must not create a revision or mark the proposal as outdated.
          if (previous && stableEscalaJson(previous) === stableEscalaJson(saved) && stableEscalaJson(input.assignments) === stableEscalaJson(assignments)) {
            closeDrawer();
            return;
          }
          onChange({
            ...input,
            employees: administrative
              ? [...input.employees.filter(item => item.id !== saved.id), saved]
              : input.employees.map(item => (item.id === saved.id ? saved : item)),
            assignments,
          });
          closeDrawer();
        }}
      />
    </fieldset>
  );

  const holidayToggle = (employee: EscalaEmployee) =>
    onStandingHolidayRest && administrative && isEscalaPlanningParticipant(employee) ? (
      <HolidayRestToggle employee={employee} disabled={standingHolidayRestDisabled} onChange={onStandingHolidayRest} />
    ) : null;

  function drawerTabs() {
    if (!open) return [];
    if (open.readOnly)
      return [
        {
          id: "record" as const,
          label: "Ficha",
          content: () =>
            subject ? (
              <PersonSummary input={input} employee={subject} />
            ) : base ? (
              <fieldset disabled>
                <WorkforceRecord base={base} registration={open.registration} section="record" />
              </fieldset>
            ) : null,
        },
      ];
    const record = (section: "record" | "journey" | "clock" | "absences" | "dismissal") => () =>
      base ? <WorkforceRecord base={base} registration={open.registration} section={section} /> : null;
    const swap = renderSwap && subject && listed && canAssignCatalogShift(subject) ? () => renderSwap(subject, closeDrawer) : undefined;
    const clockTab = (always?: () => ReactNode) =>
      swap || always ? [{ id: "clock" as const, label: "Horário", content: () => <PersonClock draft={swap} always={always} /> }] : [];
    if (base)
      return [
        { id: "record" as const, label: "Cadastro", content: record("record") },
        ...clockTab(record("clock")),
        { id: "absences" as const, label: "Afastamentos", content: record("absences") },
        ...(subject
          ? [
              {
                id: "settings" as const,
                label: "Configurações",
                content: () => (
                  <>
                    {record("journey")()}
                    {listed && holidayToggle(subject)}
                    {editor(subject)}
                    {listed && <PersonSummary input={input} employee={subject} />}
                  </>
                ),
              },
            ]
          : []),
        { id: "dismissal" as const, label: "Vínculo", content: record("dismissal") },
      ];
    if (!subject) return [];
    return [
      {
        id: "record" as const,
        label: "Cadastro",
        content: () => (
          <>
            {editor(subject)}
            {listed && <PersonSummary input={input} employee={subject} />}
          </>
        ),
      },
      ...clockTab(),
      ...(listed && holidayToggle(subject) ? [{ id: "settings" as const, label: "Configurações", content: () => holidayToggle(subject) }] : []),
    ];
  }
  const tabs = drawerTabs();

  return (
    <section className={panelClass} aria-labelledby="escala-employees-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="escala-employees-title" className="text-lg font-bold">
          Colaboradores
        </h2>
        {administrative && !managedTeam && (
          <Button
            type="button"
            disabled={!canManage || input.employees.length >= 250}
            onClick={event => {
              const initial = input.shifts.filter(shift => /^turno-inicial(?:-|$)/.test(shift.id)).map(shift => shift.id);
              const added = newEmployee(input.defaultWeeklyHours, initial.length ? initial : input.shifts.slice(0, 1).map(shift => shift.id));
              openDrawer("", "record", event.currentTarget, added);
            }}
          >
            Adicionar colaborador
          </Button>
        )}
        <div className={layoutStyles.actions}>
          {headerAction}
          {base && canChangeTeam && <NewPerson base={base} onCreated={registration => openDrawer(registration, "record", null)} />}
        </div>
      </div>
      {managedTeam ? (
        <p className={textStyles.muted}>
          Cadastro, afastamentos e demissão valem para todos os meses.{" "}
          {usesFixedWeekendProfile(input) || input.generationMode === "HOURS_ONLY"
            ? "Alterações de horário por vigência são feitas nesta proposta."
            : "Folgas semanais e mudanças de horário por vigência são ajustadas nesta proposta."}
        </p>
      ) : administrative ? (
        <>
          <p className="text-sm text-app-muted">
            A importação já prepara a equipe. Abra um cadastro somente para ajustar uma exceção. Alterações são salvas automaticamente.
          </p>
          <BulkControls input={input} disabled={!canManage} onChange={onChange} />
        </>
      ) : (
        <p className={textStyles.muted}>Para adicionar um colaborador, use um modelo de jornada aprovado pelo administrador.</p>
      )}
      <TeamFilters
        search={search}
        onSearch={setSearch}
        searchRef={searchInput}
        sector={sector}
        onSector={setSector}
        sectors={teamSectors(rows)}
        found={found}
        filters={base ? ["all", "away", "out", "dismissed"] : ["all", "away", "out"]}
        filter={filter}
        onFilter={setFilter}
      />
      <p role="status" className={textStyles.muted}>
        {!teamSize && !shown.length
          ? administrative
            ? "Nenhum colaborador cadastrado. Adicione a equipe ou importe o modelo abaixo."
            : "Nenhum colaborador cadastrado nesta filial."
          : shown.length
            ? filter === "dismissed"
              ? `${shown.length} ${shown.length === 1 ? "desligado" : "desligados"} na consulta.`
              : `${shown.length} de ${total} ${total === 1 ? "colaborador" : "colaboradores"} na consulta.`
            : "Nenhum colaborador corresponde à busca. Tente parte do nome ou a matrícula."}
      </p>
      <TeamList
        rows={shown}
        actions={actions}
        input={input}
        canEdit={canManage}
        administrative={administrative}
        onChange={onChange}
        holiday={onStandingHolidayRestAll && administrative ? { disabled: standingHolidayRestDisabled, apply: onStandingHolidayRestAll } : undefined}
      />
      {removingEmployee && (
        <section className={feedbackStyles.feedback} aria-labelledby={removalTitle}>
          <h3 ref={removalHeading} id={removalTitle} tabIndex={-1} className={textStyles.sectionTitle}>
            Remover {removingEmployee.name} da proposta?
          </h3>
          <p>
            As atribuições editáveis da proposta atual serão removidas. As revisões anteriores ficam no histórico. A próxima importação completa da equipe pode
            incluir o colaborador novamente.
          </p>
          {protectedRemoval && (
            <p className={textStyles.muted}>
              {onRemoveEmployee
                ? "A remoção está indisponível porque há bloqueios, afastamentos, feriados ou dias sem indicação explícita de edição."
                : "A remoção está indisponível porque há dias bloqueados."}
            </p>
          )}
          {removalStatus === "failed" && (
            <p role="alert" className={textStyles.errorText}>
              A remoção não foi confirmada. Confira a orientação do planejamento antes de tentar novamente.
            </p>
          )}
          {removalPending && (
            <p role="status" className={textStyles.muted}>
              Confirmando a remoção…
            </p>
          )}
          <div className={layoutStyles.actions}>
            <Button type="button" disabled={!canManage || protectedRemoval || removalPending} onClick={() => void confirmRemoval()}>
              Confirmar remoção da proposta
            </Button>
            <Button type="button" disabled={removalPending} onClick={cancelRemoval}>
              Manter colaborador
            </Button>
          </div>
        </section>
      )}
      {open && tabs.length > 0 && (
        <PersonDrawer
          key={open.draft?.id ?? open.registration}
          title={row?.name ?? subject?.name ?? "Novo colaborador"}
          subtitle={row ? `${row.registration} · ${row.sector} · ${row.role}` : subject?.registration || undefined}
          tabs={tabs}
          active={tabs.some(tab => tab.id === open.tab) ? open.tab : tabs[0].id}
          onTab={tab => setOpen(value => value && { ...value, tab })}
          onClose={closeDrawer}
        />
      )}
    </section>
  );
}
