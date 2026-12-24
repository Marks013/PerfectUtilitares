"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { presenceDaysFor } from "@/lib/escalas/clock-control";
import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { hasFpre136FortyHourWeek } from "@/lib/escalas/imports/fpre136-schedule";
import { effectiveSundayLimit, SUNDAY_RULE_START } from "@/lib/escalas/validation/labor-rules";
import { sortEmployees } from "@/lib/escalas/order";
import styles from "./escalas.module.css";

import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { revealRecoveryTarget, type EscalaRecoveryRequest } from "./recovery-navigation";
import type { EscalaEmployee, EscalaInput, WeeklyHours } from "@/lib/escalas/types";
import { indexEmployees, searchEmployees } from "./employee-search";
import { validateEmployeeForm } from "./employee-form";
import { canDisplayEscalaAction, useEscalaClientAccess } from "./access-context";
import { canAssignCatalogShift } from "@/lib/escalas/shift-catalog/reference-choices";
import { BulkControls } from "./bulk-controls";
import { FixedRestFields, PreferredRestDays } from "./fixed-rest-fields";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import { EmployeeClockChoices } from "./employee-clock-choices";
import { HistoryEditor } from "./employee-history-editor";
import { PersonClock } from "./person-clock";
import { PersonDrawer, TEAM_DRAWER_ID, type PersonTab } from "./person-drawer";
import { HolidayRestToggle, PersonSummary } from "./person-summary";
import { matchesTeamText, TeamFilters, teamSectors } from "./team-filters";
import { TeamList } from "./team-list";
import { matchesTeamFilter, teamRows, type TeamFilter, type TeamRow } from "./team-table-model";
import { type BaseTeam, WorkforceRecord } from "./workforce-record";
import { LeadershipFields } from "./leadership-fields";
import { NewPerson } from "./new-person";
import { buttonClass, Check, controlClass, Field, panelClass, primaryClass } from "./controls";
import { displayDate, newEmployee, weeklyHoursOptions } from "./workspace-model";
import { stableEscalaJson } from "@/lib/escalas/operational-input-policy";

export function EmployeeEditor({
  employee,
  input,
  managedTeam = false,
  onOpenCatalog,
  onSave,
  onCancel,
}: {
  employee: EscalaEmployee;
  input: EscalaInput;
  managedTeam?: boolean;
  onOpenCatalog?: () => void;
  onSave: (employee: EscalaEmployee) => void;
  onCancel: () => void;
}) {
  const access = useEscalaClientAccess();
  const administrative = canDisplayEscalaAction(access, "settings.manage", input.branchCode);
  const canManage = canDisplayEscalaAction(access, "employee.manage", input.branchCode)
    && canDisplayEscalaAction(access, "workspace.save", input.branchCode);
  const fixedWeekend = usesFixedWeekendProfile(input);
  const canEditRests = input.generationMode !== "HOURS_ONLY" && !fixedWeekend;
  const existing = input.employees.find((item) => item.id === employee.id);
  const [draft, setDraft] = useState(employee);
  const activeShiftIds = existing && JSON.stringify(draft.shiftIds) === JSON.stringify(employee.shiftIds) ? existing.shiftIds : draft.shiftIds;
  const usesRegisteredSundayRule = Boolean(draft.sex && input.startDate >= SUNDAY_RULE_START);
  const defaultSundayLimit = effectiveSundayLimit(draft, SUNDAY_RULE_START, false);
  const sundayExceptionHintId = useId();
  const [history, setHistory] = useState(employee.history);
  const [error, setError] = useState("");
  function change<K extends keyof EscalaEmployee>(field: K, value: EscalaEmployee[K]) {
    setDraft((previous) => ({ ...previous, ...(field === "weeklyHours" ? { weeklyHoursMode: "INDIVIDUAL" as const } : {}), [field]: value }));
  }
  const [attempt, setAttempt] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  const checked = useMemo(() => {
    if (!existing) return validateEmployeeForm({ ...draft, history }, input.employees);
    const fields = Object.entries({ ...draft, history }).filter(([key, value]) =>
      JSON.stringify(value) !== JSON.stringify(employee[key as keyof EscalaEmployee]));
    return validateEmployeeForm({ ...existing, ...Object.fromEntries(fields) }, input.employees);
  }, [draft, employee, existing, history, input.employees]);
  const fieldErrors = attempt ? checked.errors : {};
  // Na equipe da Base Global os dados pessoais são só leitura e ficam nas abas Cadastro e Vínculo; aqui só voltam se houver erro neles.
  const identity = (field: keyof typeof fieldErrors) => !managedTeam || Boolean(fieldErrors[field]);
  useEffect(() => {
    if (attempt) form.current?.querySelector<HTMLElement>('[aria-invalid="true"], [role="alert"]')?.focus();
  }, [attempt]);
  function submit(event: React.SubmitEvent) {
    event.preventDefault();
    setError("");
    setAttempt(previous => previous + 1);
    if (!canManage || !administrative || !checked.employee) return;
    try { onSave(checked.employee); }
    catch (cause) { setError(clientErrorMessage(cause, "Confira o cadastro.")); }
  }
  if (!canManage) return null;
  if (!administrative) {
    if (!existing) return null;
    if (managedTeam && !canEditRests) return <section id="escala-employee-editor" tabIndex={-1}
      aria-labelledby="escala-employee-editor-title" className={panelClass}>
      <h3 id="escala-employee-editor-title" className="font-semibold">Consultar cadastro · {existing.name}</h3>
      <p className={styles.muted}>Matrícula {existing.registration} · {existing.sector} · {existing.role}. Os dados cadastrais são mantidos na área de equipe e afastamentos da filial.</p>
      <FixedRestFields employee={existing} input={input} onChange={setDraft} />
      <button type="button" className={buttonClass} onClick={onCancel}>Fechar consulta</button>
    </section>;
    return (
      <form id="escala-employee-editor" tabIndex={-1} aria-labelledby="escala-employee-editor-title"
        className={panelClass} onSubmit={(event) => {
          event.preventDefault();
          const name = managedTeam ? existing.name : draft.name.trim();
          if (!name) { setError("Informe o nome do colaborador."); return; }
          setError("");
          try {
            onSave({
              ...existing,
              name,
              ...(canEditRests ? {
                preferredOffDays: draft.preferredOffDays,
                offMode: draft.offMode,
                fixedOffDays: draft.fixedOffDays,
                fixedRestSlots: draft.fixedRestSlots,
              } : {}),
            });
          } catch (cause) {
            setError(clientErrorMessage(cause, "Não foi possível aplicar o cadastro. Confira os dados e tente novamente."));
          }
        }}>
        <h3 id="escala-employee-editor-title" className="font-semibold">Editar colaborador</h3>
        <p className={styles.muted}>Matrícula {existing.registration} · {existing.sector} · {existing.role}</p>
        {!managedTeam && <Field label="Nome completo">
          {(id, accessibility) => <input id={id} {...accessibility} className={controlClass} required maxLength={160}
            value={draft.name} onChange={(event) => change("name", event.target.value)} />}
        </Field>}
        <FixedRestFields employee={draft} input={input} onChange={setDraft} />
        {canEditRests && <PreferredRestDays label="Dias de folga preferidos (não obrigatórios)"
          values={draft.preferredOffDays} change={(days) => change("preferredOffDays", days)} />}
        {error && <p role="alert" className={styles.errorText}>{error}</p>}
        <div className={styles.actions}>
          <button type="submit" className={primaryClass}>{managedTeam ? "Aplicar folgas semanais à proposta" : "Aplicar cadastro à proposta"}</button>
          <button type="button" className={buttonClass} onClick={onCancel}>Cancelar edição</button>
        </div>
      </form>
    );
  }
  return (
    <form ref={form} noValidate id="escala-employee-editor" tabIndex={-1} aria-labelledby="escala-employee-editor-title" onSubmit={submit} className={`${panelClass} border-app-teal focus:outline-2 focus:outline-app-action-blue`}>
      <h3 id="escala-employee-editor-title" className="font-semibold">
        {!input.employees.some((item) => item.id === employee.id) ? "Novo colaborador" : managedTeam ? "Regras nesta escala" : "Editar colaborador"}
      </h3>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] items-start gap-4">
        {identity("registration") && <Field label="Matrícula" error={fieldErrors.registration}>
          {(id, accessibility) => (
            <input
              id={id} {...accessibility}
              required
              maxLength={50}
              readOnly={managedTeam}
              value={draft.registration}
              onChange={(event) => change("registration", event.target.value)}
              className={controlClass}
            />
          )}
        </Field>}
        {identity("name") && <Field label="Nome completo" error={fieldErrors.name}>
          {(id, accessibility) => (
            <input
              id={id} {...accessibility}
              required
              maxLength={160}
              readOnly={managedTeam}
              value={draft.name}
              onChange={(event) => change("name", event.target.value)}
              className={controlClass}
            />
          )}
        </Field>}
        <Field
          label="Carga semanal de referência"
          hint="O cálculo respeita o teto legal vigente em cada semana; uma carga menor é preservada."
        >
          {(id, accessibility) => (
            <select
              id={id} {...accessibility}
              value={hasFpre136FortyHourWeek(draft) ? 40 : draft.weeklyHours}
              onChange={(event) => change("weeklyHours", Number(event.target.value) as WeeklyHours)}
              className={controlClass}
            >
              {weeklyHoursOptions(hasFpre136FortyHourWeek(draft) ? 40 : draft.weeklyHours).map((hours) => (
                <option key={hours} value={hours}>
                  {hours} horas
                </option>
              ))}
            </select>
          )}
        </Field>
        {identity("sector") && <Field label="Setor" error={fieldErrors.sector}>
          {(id, accessibility) => (
            <input
              id={id} {...accessibility}
              required
              maxLength={100}
              value={draft.sector}
              readOnly={managedTeam}
              onChange={(event) => change("sector", event.target.value)}
              className={controlClass}
            />
          )}
        </Field>}
        {identity("role") && <Field label="Cargo" error={fieldErrors.role}>
          {(id, accessibility) => (
            <input
              id={id} {...accessibility}
              required
              maxLength={100}
              value={draft.role}
              readOnly={managedTeam}
              onChange={(event) => change("role", event.target.value)}
              className={controlClass}
            />
          )}
        </Field>}
        {identity("activeFrom") && <Field
          label={existing ? "Data real de admissão (opcional)" : "Data real de admissão"}
          error={fieldErrors.activeFrom}
          hint={existing ? "Confira a data no cadastro de pessoal antes de preencher." : "Use a data registrada no cadastro de pessoal."}
        >
          {(id, accessibility) => (
            <input
              id={id} {...accessibility}
              type="date"
              max="2099-12-31"
              min="1900-01-01"
              value={draft.activeFrom}
              readOnly={managedTeam}
              required={!existing}
              onChange={(event) => change("activeFrom", event.target.value)}
              className={controlClass}
            />
          )}
        </Field>}
        {identity("sex") && <Field label="Sexo cadastral" error={fieldErrors.sex}>
          {(id, accessibility) => (
            <select id={id} {...accessibility} className={controlClass} required={!existing} disabled={managedTeam}
              value={draft.sex ?? ""} onChange={event => {
                const sex = event.target.value;
                change("sex", sex === "M" || sex === "F" ? sex : undefined);
              }}>
              <option value="">{existing ? "Não informado" : "Selecione"}</option>
              <option value="F">Feminino</option>
              <option value="M">Masculino</option>
            </select>
          )}
        </Field>}
        {identity("activeUntil") && <Field label="Fim do vínculo, se aplicável" error={fieldErrors.activeUntil}>
          {(id, accessibility) => (
            <input
              id={id} {...accessibility}
              type="date"
              max="2099-12-31"
              min={draft.activeFrom || "1900-01-01"}
              value={draft.activeUntil ?? ""}
              readOnly={managedTeam}
              onChange={(event) => change("activeUntil", event.target.value || undefined)}
              className={controlClass}
            />
          )}
        </Field>}
        {fixedWeekend && <FixedRestFields employee={draft} input={input} onChange={setDraft} />}
        {!fixedWeekend && input.generationMode === "HOURS_ONLY" && <details>
          <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">Consultar regras dos dias já registrados</summary>
          <p className="text-sm text-app-muted">Neste modo, os dias já registrados são preservados. A organização das folgas não será recalculada.</p>
          <p className="text-sm">Organização registrada: {draft.offMode === "VARIABLE" ? "variável" : draft.offMode === "MIXED" ? "uma folga fixa" : "duas folgas fixas"}. Dias fixos: {draft.fixedOffDays.map(day => ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"][day]).join(", ") || "nenhum"}.</p>
        </details>}
        {!fixedWeekend && input.generationMode !== "HOURS_ONLY" && <>
        <FixedRestFields employee={draft} input={input} onChange={setDraft} />
        <Field label="Organização das folgas">
          {(id, accessibility) => (
            <select
              id={id} {...accessibility}
              value={draft.offPattern}
              onChange={(event) => change("offPattern", event.target.value as EscalaEmployee["offPattern"])}
              className={controlClass}
            >
              <option value="ANY">Priorizar folgas separadas (padrão)</option>
              <option value="PREFER_CONSECUTIVE">Preferir consecutivas</option>
              <option value="CONSECUTIVE">Consecutivas obrigatórias</option>
            </select>
          )}
        </Field>
        {usesRegisteredSundayRule ? <p className={styles.fieldHint}><strong>Regra padrão de descanso aos domingos.</strong> Com o sexo cadastral informado,
          o limite padrão é {defaultSundayLimit === 2 ? "de dois domingos trabalhados seguidos" : "de um domingo trabalhado por vez"}.</p> : <>
        {draft.sex && input.endDate >= SUNDAY_RULE_START && <p className={styles.fieldHint}>As opções abaixo valem para o período anterior a 13/12/2026.
          A partir dessa data, o sexo cadastral define o limite padrão de {defaultSundayLimit} {defaultSundayLimit === 1 ? "domingo trabalhado seguido" : "domingos trabalhados seguidos"}.</p>}
        <Field
          label="Descanso aos domingos"
          hint="Esta configuração vale antes de 13/12/2026 ou enquanto o sexo cadastral estiver pendente."
        >
          {(id, accessibility) => (
            <select
              id={id} {...accessibility}
              value={draft.sundayRestRule ?? "PROTECTIVE"}
              onChange={(event) =>
                setDraft((previous) => ({
                  ...previous,
                  sundayRestRule: event.target.value as EscalaEmployee["sundayRestRule"],
                  maxConsecutiveSundays: event.target.value === "COMMERCE" ? 2 : 1,
                }))
              }
              className={controlClass}
            >
              <option value="PROTECTIVE">Quinzenal protetivo — todos</option>
              <option value="UNREVIEWED">Não conferido — limite protetivo</option>
              <option value="CLT_386">Mulheres — quinzenal (art. 386 da CLT)</option>
              <option value="COMMERCE">Regra geral do comércio — a cada 3 semanas</option>
            </select>
          )}
        </Field>
        <Field
          label="Máximo de domingos seguidos"
          hint="O padrão protetivo permite no máximo um domingo seguido. Dois exigem enquadramento específico conferido."
        >
          {(id, accessibility) => (
            <select
              id={id} {...accessibility}
              value={draft.sundayRestRule === "COMMERCE" ? draft.maxConsecutiveSundays : 1}
              onChange={(event) => change("maxConsecutiveSundays", Number(event.target.value) as 1 | 2)}
              className={controlClass}
            >
              <option value={1}>1 domingo</option>
              {draft.sundayRestRule === "COMMERCE" && <option value={2}>2 domingos</option>}
            </select>
          )}
        </Field>
        </>}
        </>}
        <div className={styles.field}>
          <label className={styles.check}>
            <input className={styles.checkInput} type="checkbox" checked={draft.allowTwoConsecutiveSundays === true}
              aria-describedby={sundayExceptionHintId}
              onChange={event => change("allowTwoConsecutiveSundays", event.target.checked ? true : undefined)} />
            <span>Permitir até dois domingos trabalhados seguidos para este colaborador</span>
          </label>
          <p id={sundayExceptionHintId} className={styles.fieldHint}>Ao desmarcar, volta a valer a regra padrão. O terceiro domingo seguido continua bloqueado. Esta opção não altera os dias já registrados nem comprova conformidade legal.</p>
        </div>
      </div>
      <Field label="Horário de trabalho" hint={input.generationMode === "HOURS_ONLY" ? "Informe uma referência real para propor horários. Sem horário fixo, nenhuma jornada fictícia é atribuída." : "Sem horário fixo, o sistema planeja as folgas, mas não conta essa pessoa por hora."}>
        {(id, accessibility) => <select id={id} {...accessibility} value={draft.scheduleMode ?? "TIMED"} className={controlClass}
          onChange={(event) => setDraft((previous) => ({
            ...previous,
            scheduleMode: event.target.value as EscalaEmployee["scheduleMode"],
            ...(event.target.value !== "TIMED" ? { shiftIds: [] } : {}),
          }))}>
          <option value="TIMED">Com horário informado</option>
          <option value="MISSING">{input.generationMode === "HOURS_ONLY" ? "Horário não informado (não atribuir referência fictícia)" : "Horário não informado (simular presença e folgas)"}</option>
          <option value="UNTIMED">Sem horário fixo · enquadramento conferido</option>
        </select>}
      </Field>
      {draft.scheduleMode === "MISSING" && <p className="text-sm">{input.generationMode === "HOURS_ONLY" ? "Nenhuma referência fictícia será atribuída." : "Essa pessoa participa das folgas."} Se o arquivo trouxe horários zerados, eles ficam identificados como sem horário fixo (ENC). Acrescente um horário somente se houver uma referência real.</p>}
      {draft.scheduleMode === "UNTIMED" && <p className="text-sm">
        {input.generationMode === "HOURS_ONLY" ? "Os dias já registrados são mantidos. Sem grade, não são criadas presenças ou folgas." : fixedWeekend ? "Participa da grade com as folgas fixas da filial." : "Incluído no rodízio 5×2 e descanso quinzenal protetivo, com no máximo cinco dias seguidos de trabalho."}
        Os dias de trabalho não recebem turno nem horas fictícias: os já marcados viram presença e os horários salvos com data saem ao aplicar. A carga semanal é apenas uma referência cadastral.
      </p>}
      {isAdministrativeEscalaSector(draft.sector) ? <p className={styles.muted}>Setor administrativo: o cadastro fica salvo, mas não entra na escala nem na cobertura.</p> : <Check
        label="Incluir colaborador no planejamento desta proposta"
        checked={draft.planningEnabled !== false}
        onChange={(checked) => setDraft((previous) => ({ ...previous, planningEnabled: checked, planningExclusionReason: checked ? undefined : "Não incluído manualmente nesta proposta." }))}
      />}
      {draft.planningEnabled === false && <Field label="Motivo da não inclusão" hint="Explique a decisão ou a informação que precisa ser corrigida. O cadastro permanece na equipe.">{(id, accessibility) => <input id={id} {...accessibility} maxLength={240} value={draft.planningExclusionReason ?? ""} onChange={(event) => change("planningExclusionReason", event.target.value)} className={controlClass} />}</Field>}
      {draft.scheduleMode !== "UNTIMED" && draft.scheduleMode !== "MISSING" && <EmployeeClockChoices shifts={input.shifts} ids={activeShiftIds} onChange={ids => change("shiftIds", ids)} />}
      {onOpenCatalog && <button type="button" className={buttonClass} onClick={onOpenCatalog}>Consultar catálogo global e alterar horário</button>}
      {!fixedWeekend && input.generationMode !== "HOURS_ONLY" && <PreferredRestDays
        label="Preferências de folga (não são bloqueios)"
        values={draft.preferredOffDays}
        change={(values) => change("preferredOffDays", values)}
      />}
      <LeadershipFields employee={draft} input={input} onChange={value => change("leadership", value)} />
      <details className="space-y-3 border-t border-app-border pt-3">
        <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">
          Histórico anterior e continuidade (avançado, opcional)
        </summary>
        <p className="text-sm text-app-muted">
          Informe os 21 dias anteriores a {displayDate(input.startDate)}, ou os dias desde a admissão real quando ela
          for recente. Não preencha folgas por suposição. Sem histórico, a continuidade anterior fica não verificada;
          isso não impede a proposta interna nem certifica sua conformidade legal completa.
        </p>
        <HistoryEditor employee={draft} input={input} entries={history} onChange={setHistory} />
        <Check
          label="Conferi o histórico com os registros reais do colaborador"
          checked={draft.historyKnown}
          onChange={(value) => change("historyKnown", value)}
        />
      </details>
      {(error || (attempt > 0 && !checked.employee)) && (
        <div role="alert" tabIndex={-1} className="text-sm text-app-danger-text">
          <p>{error || "Confira os campos indicados. O cadastro ainda não foi aplicado."}</p>
          {Object.entries(fieldErrors).filter(([field]) => !["registration", "name", "sector", "role", "activeFrom", "activeUntil", "sex"].includes(field))
            .map(([field, message]) => <p key={field}>{message}</p>)}
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        <button className={primaryClass} type="submit">
          Aplicar cadastro à proposta
        </button>
        <button className={buttonClass} type="button" onClick={onCancel}>
          Cancelar edição
        </button>
      </div>
    </form>
  );
}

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
  const canChangeTeam = canDisplayEscalaAction(access, "employee.manage", input.branchCode)
    && canDisplayEscalaAction(access, "workspace.save", input.branchCode);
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
  useEffect(() => {
    if (removing) removalHeading.current?.focus();
  }, [removing]);
  useEffect(() => {
    if (!canManage || !review?.employeeId || reviewedRequest.current === review.request) return;
    const employee = input.employees.find((person) => person.id === review.employeeId);
    if (!employee) return;
    reviewedRequest.current = review.request;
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
      revealRecoveryTarget("team", document, { employeeId: editorId });
    } else if (!open && returnFromEditor.current) {
      returnFromEditor.current = false;
      const trigger = editTrigger.current;
      editTrigger.current = null;
      (trigger?.isConnected && !trigger.disabled && !trigger.closest("[hidden], [inert]") ? trigger : searchInput.current)?.focus();
    }
  }, [editorId, open]);
  const employeeIndex = useMemo(() => indexEmployees(sortEmployees(input.employees)), [input.employees]);
  const rows = useMemo(() => teamRows(input, base?.snapshot), [input, base?.snapshot]);
  const found = useMemo(() => {
    const matches = new Set(searchEmployees(employeeIndex, search).map(person => person.registration));
    return rows.filter(row => (row.employee ? matches.has(row.registration) : matchesTeamText(row, search))
      && (!sector || row.sector === sector));
  }, [employeeIndex, rows, search, sector]);
  const shown = found.filter(row => matchesTeamFilter(row, filter));
  const total = rows.filter(row => matchesTeamFilter(row, "all")).length;
  const teamSize = input.employees.length;
  const removingEmployee = showRemoval ? input.employees.find((employee) => employee.id === removing) : undefined;
  const protectedRemoval = removingEmployee && input.assignments.some(day => day.employeeId === removingEmployee.id &&
    (onRemoveEmployee ? day.locked !== false || day.kind === "ABSENCE" || day.kind === "HOLIDAY" : day.locked === true));
  const removalPending = removalStatus === "saving";

  function openDrawer(registration: string, tab: PersonTab, trigger: HTMLButtonElement | null, draft?: EscalaEmployee, readOnly?: boolean) {
    editTrigger.current = trigger;
    returnFromEditor.current = false;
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
        if (!await onRemoveEmployee(employeeId)) {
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
      onChange({ ...input, employees: input.employees.filter(person => person.id !== employeeId), assignments: input.assignments.filter(day => day.employeeId !== employeeId) });
    }
    setRemoving(null);
    setRemovalStatus("idle");
    searchInput.current?.focus();
  }

  function actions(row: TeamRow) {
    const { employee, name, registration } = row;
    const hidden = (text: string) => <span className="sr-only">{text}</span>;
    const button = (label: string, tab: PersonTab, suffix: string, draft?: EscalaEmployee) => <button type="button" className={buttonClass}
      aria-controls={open?.registration === registration ? TEAM_DRAWER_ID : undefined} aria-haspopup="dialog" disabled={!canManage}
      onClick={event => openDrawer(registration, tab, event.currentTarget, draft)}>{label}{hidden(suffix)}</button>;
    // Sem permissão ou em escala publicada a ficha continua disponível para consulta.
    const view = !canManage && <button type="button" className={buttonClass} aria-haspopup="dialog"
      aria-controls={open?.registration === registration ? TEAM_DRAWER_ID : undefined}
      onClick={event => openDrawer(registration, "record", event.currentTarget, employee, true)}>Ver ficha{hidden(` de ${name}`)}</button>;
    if (!employee) return view || button("Ver ficha", "record", ` de ${name}`);
    return <>
      {view}
      {base ? button("Editar", "record", ` cadastro de ${name}`, employee)
        : button(managedReadOnly ? "Consultar cadastro" : managedRests ? "Ajustar folgas semanais" : "Editar", "record", ` ${name}`, employee)}
      {(renderSwap && canAssignCatalogShift(employee) || base && !row.dismissed) && <button type="button" className={buttonClass} aria-label={`Alterar horário de ${name}`}
        aria-haspopup="dialog" disabled={!base && swapDisabled} onClick={event => openDrawer(registration, "clock", event.currentTarget, employee)}>Horário</button>}
      {base && !row.dismissed && button("Afastar", "absences", ` ${name}`, employee)}
      {(base || onStandingHolidayRest && administrative && isEscalaPlanningParticipant(employee)) && button("Configurar", "settings", ` ${name}`, employee)}
      {base && !row.dismissed && button("Demitir", "dismissal", ` ${name}`, employee)}
      {showRemoval && <button type="button" className={buttonClass}
        disabled={!canManage || removalPending || (!onRemoveEmployee && input.assignments.some(day => day.employeeId === employee.id && day.locked))}
        onClick={() => startRemoval(employee)}>Remover<span className="sr-only"> {name} da proposta</span></button>}
    </>;
  }

  const current = open ? input.employees.find(person => open.draft ? person.id === open.draft.id : person.registration === open.registration) : undefined;
  const subject = current ?? open?.draft;
  const listed = Boolean(current);
  const row = open ? rows.find(item => item.registration === open.registration) : undefined;

  const editor = (employee: EscalaEmployee) => <fieldset disabled={!canManage}>
    <EmployeeEditor
      // A liberação de feriado é salva pelo próprio botão: não pode descartar o que está sendo digitado.
      key={stableEscalaJson({ ...employee, holidayRestStanding: false })}
      employee={employee}
      input={input}
      managedTeam={managedTeam}
      onOpenCatalog={!swapDisabled && renderSwap && canAssignCatalogShift(employee) ? () => setOpen(value => value && { ...value, tab: "clock" }) : undefined}
      onCancel={closeDrawer}
      onSave={(edited) => {
        if (!canManage) return;
        const previous = input.employees.find((item) => item.id === edited.id);
        const { holidayRestStanding: _stale, ...rest } = edited;
        const saved: EscalaEmployee = previous?.holidayRestStanding ? { ...rest, holidayRestStanding: true } : rest;
        const assignments = administrative ? presenceDaysFor(input, saved) : input.assignments;
        // Reapplying the form without a change must not create a revision or mark the proposal as outdated.
        if (previous && stableEscalaJson(previous) === stableEscalaJson(saved)
          && stableEscalaJson(input.assignments) === stableEscalaJson(assignments)) { closeDrawer(); return; }
        onChange({
          ...input,
          employees: administrative
            ? [...input.employees.filter((item) => item.id !== saved.id), saved]
            : input.employees.map((item) => item.id === saved.id ? saved : item),
          assignments,
        });
        closeDrawer();
      }}
    />
  </fieldset>;

  const holidayToggle = (employee: EscalaEmployee) => onStandingHolidayRest && administrative && isEscalaPlanningParticipant(employee)
    ? <HolidayRestToggle employee={employee} disabled={standingHolidayRestDisabled} onChange={onStandingHolidayRest} /> : null;

  function drawerTabs() {
    if (!open) return [];
    if (open.readOnly) return [{ id: "record" as const, label: "Ficha", content: () => subject
      ? <PersonSummary input={input} employee={subject} />
      : base ? <fieldset disabled><WorkforceRecord base={base} registration={open.registration} section="record" /></fieldset> : null }];
    const record = (section: "record" | "journey" | "clock" | "absences" | "dismissal") => () => base ? <WorkforceRecord base={base} registration={open.registration} section={section} /> : null;
    const swap = renderSwap && subject && listed && canAssignCatalogShift(subject) ? () => renderSwap(subject, closeDrawer) : undefined;
    const clockTab = (always?: () => ReactNode) => swap || always
      ? [{ id: "clock" as const, label: "Horário", content: () => <PersonClock draft={swap} always={always} /> }] : [];
    if (base) return [
      { id: "record" as const, label: "Cadastro", content: record("record") },
      ...clockTab(record("clock")),
      { id: "absences" as const, label: "Afastamentos", content: record("absences") },
      ...(subject ? [{ id: "settings" as const, label: "Configurações", content: () => <>
        {record("journey")()}
        {listed && holidayToggle(subject)}
        {editor(subject)}
        {listed && <PersonSummary input={input} employee={subject} />}
      </> }] : []),
      { id: "dismissal" as const, label: "Vínculo", content: record("dismissal") },
    ];
    if (!subject) return [];
    return [
      { id: "record" as const, label: "Cadastro", content: () => <>{editor(subject)}{listed && <PersonSummary input={input} employee={subject} />}</> },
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
        {administrative && !managedTeam && <button
          type="button"
          className={buttonClass}
          disabled={!canManage || input.employees.length >= 250}
          onClick={event => {
            const initial = input.shifts
              .filter((shift) => /^turno-inicial(?:-|$)/.test(shift.id))
              .map((shift) => shift.id);
            const added = newEmployee(input.defaultWeeklyHours, initial.length ? initial : input.shifts.slice(0, 1).map((shift) => shift.id));
            openDrawer("", "record", event.currentTarget, added);
          }}
        >
          Adicionar colaborador
        </button>}
        <div className={styles.actions}>
          {headerAction}
          {base && canChangeTeam && <NewPerson base={base} onCreated={registration => openDrawer(registration, "record", null)} />}
        </div>
      </div>
      {managedTeam ? <p className={styles.muted}>Cadastro, afastamentos e demissão valem para todos os meses. {usesFixedWeekendProfile(input) || input.generationMode === "HOURS_ONLY" ? "Alterações de horário por vigência são feitas nesta proposta." : "Folgas semanais e mudanças de horário por vigência são ajustadas nesta proposta."}</p> : administrative ? <>
        <p className="text-sm text-app-muted">
          A importação já prepara a equipe. Abra um cadastro somente para ajustar uma exceção. Alterações são salvas automaticamente.
        </p>
        <BulkControls input={input} disabled={!canManage} onChange={onChange} />
      </> : <p className={styles.muted}>Para adicionar um colaborador, use um modelo de jornada aprovado pelo administrador.</p>}
      <TeamFilters search={search} onSearch={setSearch} searchRef={searchInput} sector={sector} onSector={setSector} sectors={teamSectors(rows)}
        found={found} filters={base ? ["all", "away", "out", "dismissed"] : ["all", "away", "out"]} filter={filter} onFilter={setFilter} />
      <p role="status" className={styles.muted}>{!teamSize && !shown.length
        ? administrative ? "Nenhum colaborador cadastrado. Adicione a equipe ou importe o modelo abaixo." : "Nenhum colaborador cadastrado nesta filial."
        : shown.length ? filter === "dismissed" ? `${shown.length} ${shown.length === 1 ? "desligado" : "desligados"} na consulta.`
          : `${shown.length} de ${total} ${total === 1 ? "colaborador" : "colaboradores"} na consulta.`
          : "Nenhum colaborador corresponde à busca. Tente parte do nome ou a matrícula."}</p>
      <TeamList rows={shown} actions={actions} input={input} canEdit={canManage} administrative={administrative} onChange={onChange}
        holiday={onStandingHolidayRestAll && administrative ? { disabled: standingHolidayRestDisabled, apply: onStandingHolidayRestAll } : undefined} />
      {removingEmployee && <section className={styles.feedback} aria-labelledby={removalTitle}>
        <h3 ref={removalHeading} id={removalTitle} tabIndex={-1} className={styles.sectionTitle}>Remover {removingEmployee.name} da proposta?</h3>
        <p>As atribuições editáveis da proposta atual serão removidas. As revisões anteriores ficam no histórico. A próxima importação completa da equipe pode incluir o colaborador novamente.</p>
        {protectedRemoval && <p className={styles.muted}>{onRemoveEmployee
          ? "A remoção está indisponível porque há bloqueios, afastamentos, feriados ou dias sem indicação explícita de edição."
          : "A remoção está indisponível porque há dias bloqueados."}</p>}
        {removalStatus === "failed" && <p role="alert" className={styles.errorText}>A remoção não foi confirmada. Confira a orientação do planejamento antes de tentar novamente.</p>}
        {removalPending && <p role="status" className={styles.muted}>Confirmando a remoção…</p>}
        <div className={styles.actions}>
          <button type="button" className={buttonClass} disabled={!canManage || protectedRemoval || removalPending} onClick={() => void confirmRemoval()}>Confirmar remoção da proposta</button>
          <button type="button" className={buttonClass} disabled={removalPending} onClick={cancelRemoval}>Manter colaborador</button>
        </div>
      </section>}
      {open && tabs.length > 0 && <PersonDrawer key={open.draft?.id ?? open.registration}
        title={row?.name ?? subject?.name ?? "Novo colaborador"}
        subtitle={row ? `${row.registration} · ${row.sector} · ${row.role}` : subject?.registration || undefined}
        tabs={tabs} active={tabs.some(tab => tab.id === open.tab) ? open.tab : tabs[0].id}
        onTab={tab => setOpen(value => value && { ...value, tab })} onClose={closeDrawer} />}
    </section>
  );
}
