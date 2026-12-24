"use client";

import { isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { dayOfWeek } from "@/lib/escalas/dates";
import { holidayRestDates } from "@/lib/escalas/holidays/holiday-rest";
import { usesMixed42Week } from "@/lib/escalas/validation/labor-rules";
import { usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import { manualCalendarProtection } from "@/lib/escalas/manual-roster-edit";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import editorStyles from "./roster-editor.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { buttonClass, Check, controlClass, Field, primaryClass } from "../controls";
import {
  applyRosterChanges,
  applyRosterFixedRest,
  canEditBranchRosterDay,
  inspectRosterChanges,
  isFixedRosterRest,
  rosterFixedRestOption,
  rosterShiftOptions,
  rosterWorkShift,
  swapRosterDays,
  type RosterDay,
} from "./roster-model";
import { displayDate, errorMessage } from "../workspace/workspace-model";
import { employeeClockGroups, employeeClockLabel } from "../team/employee-clock-choices";
import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";

type Preview = { source: EscalaInput; input: EscalaInput; impact: ReturnType<typeof inspectRosterChanges> };

export function canChangeRosterDay(assignment: EscalaAssignment | undefined, administrative: boolean, managedTeam = false) {
  if (!assignment) return true;
  if (assignment.kind === "HOLIDAY") return false;
  if (assignment.kind === "ABSENCE") return administrative && !managedTeam && !assignment.locked;
  return canEditBranchRosterDay(assignment);
}

function usePreviewTrigger(showingPreview: boolean) {
  const trigger = useRef<HTMLButtonElement>(null);
  const returning = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!showingPreview && returning.current) {
      returning.current.focus();
      returning.current = null;
    }
  }, [showingPreview]);
  return {
    trigger,
    returnFocus: (target: HTMLElement | null = trigger.current) => {
      returning.current = target;
    },
  };
}

function Impact({
  preview,
  summary,
  controls,
  confirm,
  cancel,
}: {
  preview: Preview;
  summary: string;
  controls?: ReactNode;
  confirm: () => void;
  cancel: () => void;
}) {
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    section.current?.focus({ preventScroll: true });
    section.current?.scrollIntoView?.({ block: "nearest" });
  }, []);
  const newErrors = preview.impact.newErrors.filter(issue => issue.code !== "COVERAGE_DEFICIT");
  return (
    <section ref={section} tabIndex={-1} className={`${editorStyles.editorImpact} ${feedbackStyles.feedbackFocus}`} aria-label="Impacto da alteração">
      <p className="font-semibold">{summary}</p>
      {newErrors.length > 0 && (
        <>
          <p className="text-sm">
            {newErrors.length} {newErrors.length === 1 ? "novo conflito" : "novos conflitos"}. A alteração pode ficar no rascunho e precisa de revisão antes de
            publicar.
          </p>
          <ul className={editorStyles.editorIssues}>
            {newErrors.map(issue => (
              <li key={`${issue.code}:${issue.employeeId}:${issue.date}:${issue.message}`}>
                {issue.date ? `${displayDate(issue.date)} · ` : ""}
                {issue.message}
              </li>
            ))}
          </ul>
        </>
      )}
      {controls}
      <div className={layoutStyles.actions}>
        <button type="button" className={primaryClass} onClick={confirm}>
          {newErrors.length ? "Aplicar com conflitos ao rascunho" : "Confirmar alteração"}
        </button>
        <button type="button" className={buttonClass} onClick={cancel}>
          Voltar à edição
        </button>
      </div>
    </section>
  );
}

function dayLabel(day: EscalaAssignment | undefined, shifts: EscalaInput["shifts"]) {
  switch (day?.kind) {
    case "OFF":
      return "Folga";
    case "ABSENCE":
      return "Afastamento";
    case "HOLIDAY":
      return "Feriado";
    case "DUTY":
      return "Presença sem horário";
    case "WORK": {
      const shift = shifts.find(item => item.id === day.shiftId);
      return shift ? `Trabalho · ${employeeClockLabel(shift)}` : "Trabalho";
    }
    default:
      return "Dia sem definição";
  }
}

const weeklyRestLabels = [
  "às segundas-feiras",
  "às terças-feiras",
  "às quartas-feiras",
  "às quintas-feiras",
  "às sextas-feiras",
  "aos sábados",
  "aos domingos",
];

export function CellEditor({
  employee,
  date,
  assignment,
  input,
  canUnlock,
  canSetFixedRest,
  managedTeam = false,
  readOnly = false,
  dayEditReason,
  onApply,
  onCancel,
  onEditSchedule,
  editScheduleDisabled,
  dedicatedAbsences = false,
}: {
  employee: EscalaEmployee;
  date: string;
  assignment?: EscalaAssignment;
  input: EscalaInput;
  canUnlock: boolean;
  onApply: (input: EscalaInput) => void;
  onCancel: () => void;
  canSetFixedRest?: boolean;
  managedTeam?: boolean;
  readOnly?: boolean;
  dayEditReason?: string;
  onEditSchedule?: () => void;
  editScheduleDisabled?: boolean;
  dedicatedAbsences?: boolean;
}) {
  const editor = useRef<HTMLFormElement>(null);
  useEffect(() => {
    editor.current?.scrollIntoView?.({ block: "nearest" });
    editor.current?.focus();
  }, []);
  const access = useEscalaClientAccess();
  const administrative = canDisplayEscalaAction(access, "settings.manage", input.branchCode);
  const canApply = canDisplayEscalaAction(access, "schedule.apply", input.branchCode) && canDisplayEscalaAction(access, "workspace.save", input.branchCode);
  const canEditSchedule =
    Boolean(onEditSchedule) &&
    canDisplayEscalaAction(access, "shift.manage", input.branchCode) &&
    canDisplayEscalaAction(access, "workspace.save", input.branchCode);
  const canManageTeam = canDisplayEscalaAction(access, "employee.manage", input.branchCode);
  const mayUnlock = administrative && canUnlock && assignment?.kind !== "ABSENCE" && assignment?.kind !== "HOLIDAY";
  const managedAbsence = managedTeam && assignment?.kind === "ABSENCE";
  const protectedDay = assignment?.kind === "HOLIDAY" || (assignment?.kind === "ABSENCE" && (!administrative || managedTeam));
  const untimed = employee.scheduleMode === "UNTIMED" || employee.scheduleMode === "MISSING";
  const workKind = untimed ? "DUTY" : "WORK";
  const fixedWeekend = usesFixedWeekendProfile(input);
  const weekend = dayOfWeek(date) >= 5;
  const fixedKind = weekend ? "OFF" : workKind;
  const shifts = rosterShiftOptions(input.shifts, employee, date);
  const choices = usesMixed42Week(input, employee, date) ? employeeClockGroups(shifts) : [];
  const canChooseDailyShift = choices.length > 1;
  const referenceShiftId = assignment?.kind === "WORK" && assignment.locked ? assignment.shiftId : rosterWorkShift(input, employee, date);
  const { control, setValue, handleSubmit } = useForm<{ kind: EscalaAssignment["kind"]; mixedShiftId: string; replacementDate: string }>({
    defaultValues: { kind: assignment?.kind ?? (fixedWeekend ? fixedKind : workKind), mixedShiftId: referenceShiftId ?? "", replacementDate: "" },
  });
  const [kind, mixedShiftId, replacementDate] = useWatch({ control, name: ["kind", "mixedShiftId", "replacementDate"] });
  const shiftId = canChooseDailyShift ? mixedShiftId : referenceShiftId;
  const clockOnDate = shifts.find(shift => shift.id === shiftId);
  const [preview, setPreview] = useState<(Preview & { assignment: EscalaAssignment; fixedRest: boolean; replacementDate?: string }) | null>(null);
  const [chooseReplacement, setChooseReplacement] = useState(false);
  const [error, setError] = useState("");
  const wasLocked = assignment?.locked === true;
  const saturday = dayOfWeek(date) === 5;
  const holiday = manualCalendarProtection(input).has(date);
  const canChange =
    !readOnly && canApply && !holiday && !(dedicatedAbsences && assignment?.kind === "ABSENCE") && canChangeRosterDay(assignment, administrative, managedTeam);
  const fixedRest =
    canSetFixedRest && canChange && assignment?.kind !== "ABSENCE" && canManageTeam ? rosterFixedRestOption(input, employee, date, !administrative) : null;
  const replacements = fixedRest?.replacements;
  const replacingRest = Boolean(chooseReplacement && replacements?.length);
  const replacement = replacements?.find(day => day.date === replacementDate);
  const current =
    canChange &&
    preview?.source === input &&
    (!preview.fixedRest || fixedRest?.employee) &&
    (!managedTeam || preview.assignment.kind !== "ABSENCE") &&
    (administrative || preview.assignment.locked === (assignment ? assignment.locked : false))
      ? preview
      : null;
  const canProtectRest =
    administrative && current?.assignment.kind === "OFF" && !current.fixedRest && (!wasLocked || (mayUnlock && assignment?.kind === "OFF"));
  const { trigger, returnFocus } = usePreviewTrigger(Boolean(current));
  const offTrigger = useRef<HTMLButtonElement>(null);
  const fixedOffTrigger = useRef<HTMLButtonElement>(null);
  const replacementField = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (replacingRest) replacementField.current?.focus();
  }, [replacingRest]);
  function previewDay(nextKind: EscalaAssignment["kind"], setWeekly = false, replace?: string, decision?: { protectRest?: boolean; unlock?: boolean }) {
    setError("");
    try {
      if (
        !canChange ||
        (current && !decision) ||
        (setWeekly && !fixedRest?.employee) ||
        (fixedWeekend && nextKind !== fixedKind && nextKind !== assignment?.kind)
      )
        return;
      if (nextKind === "ABSENCE" && (dedicatedAbsences || managedTeam || !administrative)) return;
      const nextShiftId = decision?.unlock ? assignment?.shiftId : shiftId;
      if (nextKind === "WORK" && !nextShiftId) throw new Error("Defina o horário vigente do colaborador antes de marcar trabalho neste dia.");
      const sameClock = nextKind === assignment?.kind && (nextKind !== "WORK" || assignment?.shiftId === nextShiftId);
      const unlocking = wasLocked && mayUnlock && sameClock && (decision?.unlock || decision?.protectRest === false);
      const protection = unlocking
        ? false
        : assignment && (wasLocked || !administrative || setWeekly)
          ? assignment.locked
          : administrative && !setWeekly && nextKind === "OFF" && decision?.protectRest === true;
      const next: EscalaAssignment = {
        employeeId: employee.id,
        date,
        kind: nextKind,
        ...(nextKind === "WORK" ? { shiftId: nextShiftId } : {}),
        locked: protection,
      };
      const proposed = setWeekly
        ? applyRosterFixedRest(input, employee.id, date, replace, !administrative)
        : applyRosterChanges(input, [next], mayUnlock, true);
      const applied = proposed.assignments.find(day => day.employeeId === employee.id && day.date === date) ?? next;
      setPreview({
        source: input,
        input: proposed,
        assignment: applied,
        fixedRest: setWeekly,
        replacementDate: replace,
        impact: inspectRosterChanges(input, proposed, setWeekly ? employee.id : undefined),
      });
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }
  return (
    <form
      ref={editor}
      id="escala-day-editor"
      tabIndex={-1}
      aria-labelledby="escala-day-editor-title"
      className={`${editorStyles.editor} ${feedbackStyles.feedbackFocus}`}
      onSubmit={handleSubmit(values => {
        if (replacingRest) {
          if (replacement) previewDay("OFF", true, replacement.date);
        } else previewDay(values.kind);
      })}
    >
      <h3 id="escala-day-editor-title" className="font-semibold">
        {employee.registration} - {employee.name} · {displayDate(date)}
      </h3>
      <p className={textStyles.muted}>
        <strong>Na escala:</strong> {dayLabel(assignment, input.shifts)}.
      </p>
      {!canChange && dayEditReason && <p className={textStyles.muted}>{dayEditReason}</p>}
      {fixedWeekend && (
        <p className={textStyles.muted}>
          A filial tem folgas fixas aos sábados e domingos. {!managedTeam && !dedicatedAbsences && "Para lançar afastamentos, use o cadastro do colaborador."}
        </p>
      )}
      {canEditSchedule && !untimed && !holiday && assignment?.kind !== "HOLIDAY" && (
        <div className={layoutStyles.actions}>
          <button type="button" className={buttonClass} disabled={editScheduleDisabled || Boolean(current)} onClick={onEditSchedule}>
            Alterar horário a partir deste dia
          </button>
          {editScheduleDisabled && !dayEditReason && (
            <p className={textStyles.muted}>Salve o rascunho e conclua a conferência em aberto para trocar o horário.</p>
          )}
        </div>
      )}
      {employee.scheduleMode === "MISSING" && <p className={textStyles.muted}>A presença sem horário definido não entra na contagem por hora.</p>}
      {wasLocked && canChange && <p className={textStyles.muted}>A próxima geração preservará este dia. Você ainda pode ajustar a marcação manualmente.</p>}
      {holiday && <p className={textStyles.muted}>A marcação deste feriado ou fechamento fica protegida.</p>}
      {protectedDay && !managedAbsence && (!dedicatedAbsences || assignment?.kind === "HOLIDAY") && (
        <p className={textStyles.muted}>Afastamentos e feriados registrados são preservados. Consulte o administrador para corrigir este dia.</p>
      )}
      {!dedicatedAbsences && managedTeam && (managedAbsence || (canChange && administrative)) && (
        <p className={textStyles.muted}>
          {canManageTeam
            ? "Para lançar ou corrigir afastamentos, use a área de equipe e afastamentos da filial."
            : "Afastamento registrado na base da filial. Solicite a correção a quem gerencia a equipe."}
        </p>
      )}
      {canChange && (
        <fieldset disabled={Boolean(current)} className={layoutStyles.stackSmall}>
          <div className={layoutStyles.actions}>
            {(!fixedWeekend || weekend) && (
              <button
                ref={offTrigger}
                type="button"
                className={buttonClass}
                onClick={() => {
                  setChooseReplacement(false);
                  setValue("kind", "OFF");
                  previewDay("OFF");
                }}
              >
                Marcar folga
              </button>
            )}
            {fixedRest?.employee && (
              <button
                ref={fixedOffTrigger}
                type="button"
                className={buttonClass}
                aria-expanded={replacements?.length ? replacingRest : undefined}
                aria-controls={replacements?.length ? "escala-fixed-rest-replacement" : undefined}
                onClick={() => {
                  setValue("kind", "OFF");
                  setError("");
                  setValue("replacementDate", "");
                  if (replacements?.length) setChooseReplacement(value => !value);
                  else previewDay("OFF", true);
                }}
              >
                Marcar folga fixa {weeklyRestLabels[dayOfWeek(date)]}
              </button>
            )}
            {(!fixedWeekend || !weekend) && (
              <button
                type="button"
                className={`${buttonClass} ${editorStyles.areaTab}`}
                aria-pressed={kind === workKind}
                onClick={() => {
                  setChooseReplacement(false);
                  setError("");
                  setValue("kind", workKind);
                }}
              >
                {untimed ? "Marcar presença" : canChooseDailyShift ? "Trabalho · 8h ou 9h" : "Marcar trabalho"}
              </button>
            )}
          </div>
          {fixedRest?.message && <p className={textStyles.muted}>{fixedRest.message}</p>}
          {fixedRest?.employee && !saturday && (
            <p className={textStyles.muted}>Marcar folga ajusta só este dia. A folga fixa também orienta a próxima geração da escala.</p>
          )}
          {saturday && !fixedWeekend && !holiday && !protectedDay && (
            <p className={textStyles.muted}>
              Você pode registrar folga no sábado. A proposta automática mantém as folgas de sábado já fixas ou bloqueadas e distribui as novas folgas pelos
              outros dias da semana.
            </p>
          )}
          {replacingRest && (
            <div id="escala-fixed-rest-replacement" className={layoutStyles.stackSmall}>
              <p className={textStyles.muted}>
                Esta semana já tem duas folgas. Escolha qual folga móvel volta a ser dia de trabalho. Os dois ajustes serão confirmados juntos.
              </p>
              <Field label="Folga móvel que será substituída">
                {id => (
                  <select
                    ref={replacementField}
                    id={id}
                    className={controlClass}
                    value={replacement?.date ?? ""}
                    onChange={event => {
                      setValue("replacementDate", event.target.value);
                      setError("");
                    }}
                  >
                    <option value="">Escolha o dia</option>
                    {replacements?.map(day => (
                      <option key={day.date} value={day.date}>
                        {displayDate(day.date)}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <button type="submit" className={primaryClass} disabled={!replacement}>
                Conferir troca e folga fixa
              </button>
            </div>
          )}
          {kind === "WORK" && canChooseDailyShift && (
            <Field label="Horário de trabalho neste dia (jornada 8h/9h)">
              {id => (
                <select id={id} required value={shiftId} className={controlClass} onChange={event => setValue("mixedShiftId", event.target.value)}>
                  <option value="">Escolha um turno permitido</option>
                  {choices.map(({ key, clocks, title }) => (
                    <option key={key} value={(clocks.find(shift => shift.id === shiftId) ?? clocks[0]).id}>
                      {title}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
          {kind === "WORK" && !canChooseDailyShift && (
            <p className={textStyles.muted}>
              <strong>Horário neste dia:</strong>{" "}
              {clockOnDate ? employeeClockLabel(clockOnDate) : "Sem horário definido. Use Alterar horário para escolher a partir de que dia ele vale."}
            </p>
          )}
          {wasLocked && mayUnlock && assignment && (
            <button type="button" className={buttonClass} onClick={() => previewDay(assignment.kind, false, undefined, { unlock: true })}>
              Retirar proteção deste dia
            </button>
          )}
          {administrative && !wasLocked && !managedTeam && !dedicatedAbsences && (
            <details className={disclosureStyles.disclosure}>
              <summary className={disclosureStyles.disclosureTrigger}>Opções de edição</summary>
              <button
                type="button"
                className={`${buttonClass} ${editorStyles.areaTab}`}
                aria-pressed={kind === "ABSENCE"}
                onClick={() => {
                  setError("");
                  setValue("kind", "ABSENCE");
                }}
              >
                Marcar afastamento
              </button>
            </details>
          )}
          {(wasLocked || kind !== "OFF") && (
            <div className={layoutStyles.actions}>
              <button ref={trigger} type="submit" className={primaryClass} disabled={kind === "WORK" && !shiftId}>
                Conferir alteração
              </button>
            </div>
          )}
        </fieldset>
      )}
      {employee.sourceSchedule && (
        <details className={disclosureStyles.disclosure}>
          <summary className={disclosureStyles.disclosureTrigger}>Horário importado</summary>
          <p className={textStyles.muted}>
            {employee.sourceSchedule.weekday}. Referência {employee.sourceSchedule.code} · {employee.sourceSchedule.description}.
          </p>
        </details>
      )}
      {error && (
        <p role="alert" className={textStyles.errorText}>
          {error}
        </p>
      )}
      {current && (
        <Impact
          preview={current}
          summary={`${displayDate(date)} · ${current.fixedRest ? `Folga fixa ${weeklyRestLabels[dayOfWeek(date)]}` : wasLocked && current.assignment.locked === false ? "Retirar proteção nas próximas gerações" : dayLabel(current.assignment, input.shifts)}${current.replacementDate ? ` · ${displayDate(current.replacementDate)} volta a ser dia de trabalho` : ""}`}
          controls={
            canProtectRest && (
              <Check
                label="Preservar esta decisão nas próximas gerações"
                checked={current.assignment.locked === true}
                onChange={protectRest => previewDay("OFF", false, undefined, { protectRest })}
              />
            )
          }
          confirm={() => onApply(current.input)}
          cancel={() => {
            returnFocus(
              current.replacementDate
                ? replacementField.current
                : current.fixedRest
                  ? fixedOffTrigger.current
                  : !wasLocked && current.assignment.kind === "OFF"
                    ? offTrigger.current
                    : undefined,
            );
            setPreview(null);
          }}
        />
      )}
      <button type="button" className={buttonClass} onClick={onCancel}>
        {canChange ? "Cancelar edição" : "Fechar consulta"}
      </button>
    </form>
  );
}

export function SwapEditor({ input, first, dates, onApply }: { input: EscalaInput; first: RosterDay; dates: string[]; onApply: (next: EscalaInput) => void }) {
  const access = useEscalaClientAccess();
  const administrative = canDisplayEscalaAction(access, "settings.manage", input.branchCode);
  const canApply = canDisplayEscalaAction(access, "schedule.apply", input.branchCode) && canDisplayEscalaAction(access, "workspace.save", input.branchCode);
  const { control, setValue, handleSubmit } = useForm<{ employeeId: string; date: string }>({ defaultValues: { employeeId: "", date: "" } });
  const [employeeId, date] = useWatch({ control, name: ["employeeId", "date"] });
  const [preview, setPreview] = useState<(Preview & { administrative: boolean; summary: string }) | null>(null);
  const [error, setError] = useState("");
  const current = canApply && preview?.source === input && preview.administrative === administrative ? preview : null;
  const { trigger, returnFocus } = usePreviewTrigger(Boolean(current));
  const firstKind = input.assignments.find(day => day.employeeId === first.employeeId && day.date === first.date)?.kind;
  const targetsByEmployee = useMemo(() => {
    const visible = new Set(dates);
    const people = new Map(input.employees.filter(isEscalaPlanningParticipant).map(person => [person.id, person]));
    const targets = new Map<string, EscalaAssignment[]>();
    const protectedDates = new Set([...input.policy.closedDates, ...holidayRestDates(input)]);
    const source = people.get(first.employeeId);
    if (!source || protectedDates.has(first.date) || (firstKind === "OFF" && isFixedRosterRest(input, source, first.date))) return targets;
    for (const day of input.assignments) {
      const person = people.get(day.employeeId);
      if (
        !person ||
        !visible.has(day.date) ||
        !canChangeRosterDay(day, administrative, false) ||
        protectedDates.has(day.date) ||
        (firstKind === "OFF" ? day.kind !== "WORK" && day.kind !== "DUTY" : day.kind !== "OFF" || isFixedRosterRest(input, person, day.date))
      )
        continue;
      if (day.employeeId === first.employeeId && day.date === first.date) continue;
      if ((person.activeFrom && day.date < person.activeFrom) || (person.activeUntil && day.date > person.activeUntil)) continue;
      const entries = targets.get(day.employeeId);
      if (entries) entries.push(day);
      else targets.set(day.employeeId, [day]);
    }
    return targets;
  }, [input, dates, first.employeeId, first.date, administrative, firstKind]);
  const choices = [...(targetsByEmployee.get(employeeId) ?? [])].sort((a, b) => a.date.localeCompare(b.date));
  const target = choices.find(day => day.date === (date || first.date));
  return (
    <details className={editorStyles.editorImpact}>
      <summary className={disclosureStyles.disclosureTrigger}>Trocar folga com outro dia</summary>
      <p className={textStyles.muted}>Troque um dia de folga por um dia de trabalho. Cada colaborador mantém o próprio horário.</p>
      {targetsByEmployee.size === 0 && <p className={textStyles.muted}>Nenhum outro dia compatível e editável neste período.</p>}
      <form
        className="space-y-3"
        onSubmit={handleSubmit(() => {
          setError("");
          if (!canApply || !target || current) return;
          try {
            const origin = input.assignments.find(day => day.employeeId === first.employeeId && day.date === first.date);
            if (origin?.kind === "HOLIDAY") {
              throw new Error("Feriados registrados não podem ser trocados. Escolha outro dia.");
            }
            const second: RosterDay = { employeeId: target.employeeId, date: target.date };
            const next = swapRosterDays(input, first, second, { branchScoped: !administrative });
            const person = input.employees.find(person => person.id === target.employeeId);
            const summary = `Troca de ${displayDate(first.date)} com ${person?.name ?? "colaborador"} em ${displayDate(target.date)}`;
            setPreview({ source: input, input: next, administrative, summary, impact: inspectRosterChanges(input, next) });
          } catch (cause) {
            setPreview(null);
            setError(errorMessage(cause));
          }
        })}
      >
        <fieldset disabled={Boolean(current) || !canApply || targetsByEmployee.size === 0} className={layoutStyles.formGrid}>
          <Field label="Colaborador para a troca">
            {id => (
              <select
                id={id}
                required
                value={employeeId}
                className={controlClass}
                onChange={event => {
                  setValue("employeeId", event.target.value);
                  setValue("date", "");
                  setError("");
                }}
              >
                <option value="" disabled>
                  Escolha o colaborador
                </option>
                {input.employees
                  .filter(person => targetsByEmployee.has(person.id))
                  .map(person => (
                    <option key={person.id} value={person.id}>
                      {person.name === "" ? person.registration : `${person.name} · ${person.registration}`}
                      {person.id === first.employeeId ? " (mesma pessoa)" : ""}
                    </option>
                  ))}
              </select>
            )}
          </Field>
          <Field label="Data para a troca">
            {id => (
              <select
                id={id}
                required
                disabled={!employeeId}
                value={target?.date ?? ""}
                className={controlClass}
                onChange={event => {
                  setValue("date", event.target.value);
                  setError("");
                }}
              >
                <option value="" disabled>
                  {employeeId ? "Escolha o dia" : "Selecione o colaborador primeiro"}
                </option>
                {choices.map(day => (
                  <option key={day.date} value={day.date}>
                    {displayDate(day.date)} · {dayLabel(day, input.shifts)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <div className={layoutStyles.actions}>
            <button ref={trigger} type="submit" className={buttonClass} disabled={!target}>
              Conferir troca
            </button>
          </div>
        </fieldset>
      </form>
      {error && (
        <p role="alert" className={textStyles.errorText}>
          {error}
        </p>
      )}
      {current && (
        <Impact
          preview={current}
          summary={current.summary}
          confirm={() => onApply(current.input)}
          cancel={() => {
            returnFocus();
            setPreview(null);
          }}
        />
      )}
    </details>
  );
}
