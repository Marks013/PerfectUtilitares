"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { addDays, isDate, operationalDates } from "@/lib/escalas/dates";
import { holidayRestDates } from "@/lib/escalas/holidays/holiday-rest";
import { manualCalendarProtection } from "@/lib/escalas/manual-roster-edit";
import { escalaAbsenceReasonLabels, type EscalaAbsenceReason, type EscalaAssignment, type EscalaEmployee, type EscalaInput } from "@/lib/escalas/types";
import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";
import { absencePeriods } from "./absence-import";
import { ABSENCE_OPEN_ENDED_LABEL, AbsenceDateFields } from "./absence-date-fields";
import { AbsenceReasonField } from "./absence-reason-field";
import { buttonClass, Check, primaryClass } from "../controls";
import { absencePropagationNotice } from "./absence-propagation-notice";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { canSelectRosterBulkDay } from "../roster/roster-bulk-model";
import { changeWorkforce, readWorkforce, type WorkforceChange } from "../workforce/workforce-panel-client";
import { displayDate } from "../workspace/workspace-model";
import type { AbsenceCommand } from "../workspace/workspace-team-actions";

type Period = { startDate: string; endDate: string | null; reason?: EscalaAbsenceReason };
type ClosedPeriod = { startDate: string; endDate: string };
type LocalChange = (command: AbsenceCommand) => Promise<boolean>;
/** `notice` conta o que os rascunhos abertos receberam ou não da Base Global. */
type GlobalChange = (notice: string) => void;

function mayEditRosterAbsence(input: EscalaInput, person: EscalaEmployee, date: string, administrator: boolean, assignment?: EscalaAssignment) {
  return (
    operationalDates(input).includes(date) &&
    person.planningEnabled !== false &&
    date >= person.activeFrom &&
    (!person.activeUntil || date <= person.activeUntil) &&
    assignment?.kind !== "HOLIDAY" &&
    !input.policy.closedDates.includes(date) &&
    !holidayRestDates(input).has(date) &&
    assignment?.locked !== true &&
    (administrator || !assignment || assignment.kind === "ABSENCE" || assignment.locked === false)
  );
}

export function branchAbsenceChange(registration: string, next: Period, previous?: Period): WorkforceChange {
  const { startDate, endDate, reason } = next;
  if (previous?.endDate === null && endDate && startDate === previous.startDate && (!reason || reason === previous.reason)) {
    return { action: "SET_RETURN_DATE", registration, startDate, returnDate: addDays(endDate, 1) };
  }
  return {
    action: "SET_ABSENCE",
    registration,
    startDate,
    endDate,
    ...(reason ? { reason } : {}),
    ...(previous ? { previousStartDate: previous.startDate } : {}),
  };
}

export function RosterCellAbsence({
  input,
  person,
  date,
  assignment,
  administrator,
  managed,
  legacyDays,
  onLocalChange,
  onGlobalChange,
}: {
  input: EscalaInput;
  person: EscalaEmployee;
  date: string;
  assignment?: EscalaAssignment;
  administrator: boolean;
  managed: boolean;
  legacyDays?: readonly [string, string][];
  onLocalChange?: LocalChange;
  onGlobalChange?: GlobalChange;
}) {
  const [expanded, setExpanded] = useState(false);
  const access = useEscalaClientAccess();
  const legacy = managed && legacyDays?.some(([personId, day]) => personId === person.id && date === day);
  if (
    !canDisplayEscalaAction(access, "workspace.save", input.branchCode) ||
    !canDisplayEscalaAction(access, "employee.manage", input.branchCode) ||
    !mayEditRosterAbsence(input, person, date, administrator, assignment)
  )
    return null;
  const global = managed && !legacy;
  if (global ? !onGlobalChange : !onLocalChange) return null;
  const isAbsence = assignment?.kind === "ABSENCE";
  return (
    <details className={disclosureStyles.disclosure} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className={disclosureStyles.disclosureTrigger}>{isAbsence ? "Conferir ou corrigir afastamento" : "Lançar afastamento"}</summary>
      {expanded && (
        <div className={disclosureStyles.disclosureBody}>
          {global && onGlobalChange ? (
            <BranchAbsence branchCode={input.branchCode} person={person} date={date} existing={isAbsence} onChanged={onGlobalChange} />
          ) : (
            onLocalChange && (
              <DraftAbsence
                input={input}
                person={person}
                date={date}
                assignment={assignment}
                administrator={administrator}
                legacyDays={legacy ? legacyDays : undefined}
                onChanged={onLocalChange}
              />
            )
          )}
        </div>
      )}
    </details>
  );
}

function selectedAbsencePeriod(
  input: EscalaInput,
  person: EscalaEmployee,
  dates: readonly string[],
  managed: boolean,
  administrative: boolean,
): ClosedPeriod | undefined {
  const current = input.employees.find(employee => employee.id === person.id && employee.registration === person.registration);
  if (!current || dates.length < 2 || dates.some(date => !isDate(date))) return;
  const selected = [...dates].sort();
  const savedDays = new Map(input.assignments.filter(day => day.employeeId === current.id).map(day => [day.date, day]));
  const visible = new Set(operationalDates(input));
  const protectedDates = manualCalendarProtection(input);
  if (
    selected.some(
      (date, index) =>
        (index > 0 && addDays(selected[index - 1], 1) !== date) ||
        !canSelectRosterBulkDay({
          input,
          person: current,
          date,
          assignment: savedDays.get(date),
          mode: "ABSENCE",
          visible,
          protectedDates,
          managed,
          administrative,
        }),
    )
  )
    return;
  return { startDate: selected[0], endDate: selected[selected.length - 1] };
}

export function RosterBulkAbsence({
  input,
  person,
  dates,
  managed,
  onLocalChange,
  onGlobalChange,
  onDone,
  onBusyChange,
}: {
  input: EscalaInput;
  person: EscalaEmployee;
  dates: readonly string[];
  managed: boolean;
  onLocalChange?: LocalChange;
  onGlobalChange?: GlobalChange;
  onDone: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const access = useEscalaClientAccess();
  if (!canDisplayEscalaAction(access, "workspace.save", input.branchCode) || !canDisplayEscalaAction(access, "employee.manage", input.branchCode)) return null;
  const period = selectedAbsencePeriod(input, person, dates, managed, canDisplayEscalaAction(access, "settings.manage", input.branchCode));
  if (!period) return <p role="alert">Selecione dias consecutivos e editáveis, sem incluir marcações protegidas.</p>;
  const key = JSON.stringify([input.branchCode, person.id, period.startDate, period.endDate]);
  if (managed && onGlobalChange)
    return (
      <BranchAbsence
        key={key}
        branchCode={input.branchCode}
        person={person}
        date={period.startDate}
        existing={false}
        bulk={{ period, days: dates.length, onDone, onBusyChange }}
        onChanged={onGlobalChange}
      />
    );
  if (managed || !onLocalChange) return null;
  return (
    <ConfirmBulkAbsence
      key={key}
      person={person}
      period={period}
      days={dates.length}
      managed={false}
      save={() => onLocalChange({ action: "ADD_ABSENCE", employeeId: person.id, ...period })}
      onDone={onDone}
      onBusyChange={onBusyChange}
    />
  );
}

function DraftAbsence({
  input,
  person,
  date,
  assignment,
  administrator,
  legacyDays,
  onChanged,
}: {
  input: EscalaInput;
  person: EscalaEmployee;
  date: string;
  assignment?: EscalaAssignment;
  administrator: boolean;
  legacyDays?: readonly [string, string][];
  onChanged: LocalChange;
}) {
  const dates = operationalDates(input);
  const allowed = new Set(dates);
  const source = assignment?.absenceSource;
  const legacy = legacyDays && new Set(legacyDays.filter(([id]) => id === person.id).map(([, day]) => day));
  const period =
    assignment?.kind === "ABSENCE"
      ? absencePeriods(
          input.assignments.filter(
            day =>
              day.employeeId === person.id &&
              day.locked !== true &&
              day.absenceSource === source &&
              day.absenceReason === assignment.absenceReason &&
              allowed.has(day.date) &&
              (!legacy || legacy.has(day.date)),
          ),
        ).find(range => range.startDate <= date && date <= range.endDate)
      : undefined;
  if (assignment?.kind === "ABSENCE" && (!period || (!administrator && source !== "MANUAL"))) {
    return <p className={textStyles.muted}>Afastamento importado ou protegido. Consulte a administração para corrigir o período.</p>;
  }
  const min = person.activeFrom > dates[0] ? person.activeFrom : dates[0];
  const last = dates.at(-1);
  const max = person.activeUntil && last && person.activeUntil < last ? person.activeUntil : last;
  const hint = assignment?.absenceReason
    ? `${escalaAbsenceReasonLabels[assignment.absenceReason]}. A alteração vale apenas para este rascunho.`
    : "A alteração vale apenas para este rascunho.";
  return (
    <AbsencePeriodForm
      initial={period}
      date={date}
      min={min}
      max={max}
      removeOnly={Boolean(legacy)}
      hint={hint}
      save={async ({ startDate, endDate }) => {
        if (!endDate) return false;
        return onChanged(
          period
            ? { action: "UPDATE_ABSENCE", employeeId: person.id, startDate, endDate, previousStartDate: period.startDate, previousEndDate: period.endDate }
            : { action: "ADD_ABSENCE", employeeId: person.id, startDate, endDate },
        );
      }}
      remove={period ? () => onChanged({ action: "REMOVE_ABSENCE", employeeId: person.id, startDate: period.startDate, endDate: period.endDate }) : undefined}
    />
  );
}

function BranchAbsence({
  branchCode,
  person,
  date,
  existing,
  onChanged,
  bulk,
}: {
  branchCode: string;
  person: EscalaEmployee;
  date: string;
  existing: boolean;
  onChanged: GlobalChange;
  bulk?: { period: ClosedPeriod; days: number; onDone: () => void; onBusyChange?: (busy: boolean) => void };
}) {
  const writer = useRef<AbortController | null>(null);
  const propagation = useRef("");
  const queryClient = useQueryClient();
  const queryKey = ["escalas", "workforce-absences", branchCode, person.registration, date];
  // Só relê a pedido ou depois de gravar: a revisão lida é a que autoriza a próxima gravação.
  const base = useQuery({
    queryKey,
    queryFn: ({ signal }) => readWorkforce(branchCode, signal),
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  useEffect(() => () => writer.current?.abort(), []);

  if (base.isError && !base.isFetching)
    return (
      <div className={layoutStyles.stackSmall}>
        <p role="alert">{clientErrorMessage(base.error, "Não foi possível consultar os afastamentos da filial.")}</p>
        <button type="button" className={buttonClass} onClick={() => void base.refetch()}>
          Tentar novamente
        </button>
      </div>
    );
  const snapshot = base.data;
  if (!snapshot)
    return (
      <p role="status" className={textStyles.muted}>
        Consultando os afastamentos da filial…
      </p>
    );
  const { registration } = person;
  const member = snapshot.people.find(entry => entry.employee.registration === registration && entry.branchCode === branchCode);
  if (!member)
    return (
      <p role="status" className={textStyles.muted}>
        A matrícula não consta mais nesta filial. Atualize a equipe para continuar.
      </p>
    );
  const covering = snapshot.absences.filter(item => item.registration === registration && item.startDate <= date && (!item.endDate || date <= item.endDate));
  if (!bulk && (covering.length > 1 || (existing && covering.length === 0))) {
    return (
      <p role="status" className={textStyles.muted}>
        O afastamento exibido não corresponde a um único período da base. Confira os registros na área da equipe antes de editar.
      </p>
    );
  }
  const period = covering[0];
  async function mutate(command: Parameters<typeof changeWorkforce>[2]) {
    if (!snapshot || writer.current) return false;
    const controller = new AbortController();
    writer.current = controller;
    try {
      const result = await changeWorkforce(branchCode, snapshot.revision, command, controller.signal);
      if (controller.signal.aborted) return false;
      // Re-read instead of inventing a new snapshot. A concurrent edit will still be rejected by CAS.
      // Dias fixados impedem o rascunho de receber o período; quem lançou precisa ver isso.
      propagation.current = absencePropagationNotice(result.drafts).trim();
      if (result.changed && !bulk) {
        void queryClient.resetQueries({ queryKey, exact: true });
        onChanged(propagation.current);
      }
      return !bulk || result.changed;
    } finally {
      if (writer.current === controller) writer.current = null;
    }
  }
  const hint = "A base da filial será atualizada. Os rascunhos recebem o novo período sozinhos e escalas publicadas ficam preservadas.";
  if (bulk) {
    const { period, days, onDone } = bulk;
    if ((member.employee.activeFrom && period.startDate < member.employee.activeFrom) || (member.dismissedFrom && period.endDate >= member.dismissedFrom)) {
      return <p role="alert">O colaborador não está vinculado à filial durante todo o período selecionado.</p>;
    }
    if (
      snapshot.absences.some(
        item => item.registration === registration && item.startDate <= period.endDate && (!item.endDate || item.endDate >= period.startDate),
      )
    ) {
      return <p role="alert">Já existe um afastamento que coincide com o período selecionado. Confira o registro na Base Global.</p>;
    }
    return (
      <ConfirmBulkAbsence
        person={person}
        period={period}
        days={days}
        managed
        onDone={() => {
          onDone();
          onChanged(propagation.current);
        }}
        onBusyChange={bulk.onBusyChange}
        save={reason => mutate(branchAbsenceChange(registration, { ...period, ...(reason ? { reason } : {}) }))}
      />
    );
  }
  return (
    <AbsencePeriodForm
      initial={period}
      date={date}
      allowOpen
      withReason
      min={member.employee.activeFrom || person.activeFrom}
      hint={period?.reason ? `${escalaAbsenceReasonLabels[period.reason]}. ${hint}` : hint}
      save={next => mutate(branchAbsenceChange(registration, next, period))}
      remove={period ? () => mutate({ action: "REMOVE_ABSENCE", registration, startDate: period.startDate }) : undefined}
    />
  );
}

function ConfirmBulkAbsence({
  person,
  period,
  days,
  managed,
  save,
  onDone,
  onBusyChange,
}: {
  person: EscalaEmployee;
  period: ClosedPeriod;
  days: number;
  managed: boolean;
  save: (reason?: EscalaAbsenceReason) => Promise<boolean>;
  onDone: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const {
    control,
    setValue,
    handleSubmit,
    setError,
    clearErrors,
    formState: { errors },
  } = useForm<{ reason: EscalaAbsenceReason | "" }>({
    defaultValues: { reason: "" },
  });
  const reason = useWatch({ control, name: "reason" });
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const writing = useMutation({
    gcTime: 0,
    mutationFn: async (chosen?: EscalaAbsenceReason) => {
      try {
        onBusyChange?.(true);
        const saved = await save(chosen);
        if (saved && mounted.current) onDone();
        return saved;
      } finally {
        onBusyChange?.(false);
      }
    },
  });
  // Depois de confirmado o formulário continua travado até a seleção ser fechada.
  const pending = writing.isPending || writing.data === true;
  const error =
    errors.root?.message ??
    (writing.isError
      ? clientErrorMessage(writing.error, "Não foi possível salvar o afastamento.")
      : writing.data === false
        ? "O afastamento não foi confirmado. Confira o planejamento e tente novamente."
        : "");
  const confirm = handleSubmit(values => {
    if (busy.current) return;
    if (managed && !values.reason) {
      setError("root", { message: "Escolha o motivo do afastamento." });
      return;
    }
    busy.current = true;
    clearErrors();
    writing.mutate(values.reason || undefined, {
      onSettled: saved => {
        if (!saved) busy.current = false;
      },
    });
  });
  return (
    <form className={layoutStyles.stackSmall} aria-label="Confirmar afastamento em lote" onSubmit={confirm}>
      <p>
        <strong>{person.name}</strong>: {days} dias, de {displayDate(period.startDate)} a {displayDate(period.endDate)}.
      </p>
      <p className={textStyles.muted}>
        {managed
          ? "O afastamento será lançado na Base Global da filial e refletirá nos rascunhos vinculados. Escalas publicadas ficam preservadas."
          : "O afastamento será lançado somente neste rascunho. Escalas publicadas ficam preservadas."}
      </p>
      {managed && <AbsenceReasonField value={reason} onChange={value => setValue("reason", value)} disabled={pending} />}
      <div className={layoutStyles.actions}>
        <button type="submit" className={primaryClass} disabled={pending}>
          Confirmar afastamento
        </button>
      </div>
      {pending && <p role="status">Salvando afastamento…</p>}
      {error && (
        <p role="alert" className={textStyles.errorText}>
          {error}
        </p>
      )}
    </form>
  );
}

function AbsencePeriodForm({
  initial,
  date,
  min,
  max,
  allowOpen,
  removeOnly,
  withReason,
  hint,
  save,
  remove,
}: {
  initial?: Period;
  date: string;
  min?: string;
  max?: string;
  allowOpen?: boolean;
  removeOnly?: boolean;
  withReason?: boolean;
  hint: string;
  save: (period: Period) => Promise<boolean>;
  remove?: () => Promise<boolean>;
}) {
  const {
    control,
    setValue,
    handleSubmit,
    setError,
    clearErrors,
    formState: { errors },
  } = useForm<{
    start: string;
    end: string;
    openEnded: boolean;
    reason: EscalaAbsenceReason | "";
  }>({
    defaultValues: { start: initial?.startDate ?? date, end: initial?.endDate ?? date, openEnded: initial?.endDate === null, reason: initial?.reason ?? "" },
  });
  const [start, end, openEnded, reason] = useWatch({ control, name: ["start", "end", "openEnded", "reason"] });
  const [confirm, setConfirm] = useState(false);
  const busy = useRef(false);
  const writing = useMutation({
    gcTime: 0,
    mutationFn: ({ operation }: { operation: () => Promise<boolean>; success: string }) => operation(),
  });
  const pending = writing.isPending;
  const message = writing.data ? writing.variables.success : "";
  const error =
    errors.root?.message ??
    (writing.isError
      ? clientErrorMessage(writing.error, "Não foi possível salvar o afastamento.")
      : writing.data === false
        ? "A alteração não foi confirmada. Confira as mensagens do planejamento antes de tentar novamente."
        : "");

  function perform(operation: () => Promise<boolean>, success: string) {
    if (busy.current) return;
    busy.current = true;
    clearErrors();
    writing.mutate(
      { operation, success },
      {
        onSuccess: saved => {
          if (saved) setConfirm(false);
        },
        onSettled: () => {
          busy.current = false;
        },
      },
    );
  }

  const submit = handleSubmit(values => {
    if (confirm || removeOnly) return;
    if (
      !isDate(values.start) ||
      (min && values.start < min && values.start !== initial?.startDate) ||
      (max && values.start > max) ||
      (!values.openEnded && (!isDate(values.end) || values.end < values.start || (max && values.end > max)))
    ) {
      setError("root", { message: "Informe datas válidas dentro do período disponível para o colaborador." });
      return;
    }
    if (withReason && !values.reason) {
      setError("root", { message: "Escolha o motivo do afastamento." });
      return;
    }
    perform(
      () => save({ startDate: values.start, endDate: values.openEnded ? null : values.end, ...(withReason && values.reason ? { reason: values.reason } : {}) }),
      "Afastamento salvo.",
    );
  });

  return (
    <form className={layoutStyles.stackSmall} aria-label="Afastamento deste colaborador" onSubmit={submit}>
      <p className={textStyles.muted}>{hint}</p>
      {removeOnly && initial ? (
        <p>
          Período anterior neste rascunho: {displayDate(initial.startDate)} a {initial.endDate ? displayDate(initial.endDate) : "sem fim informado"}.
        </p>
      ) : (
        <fieldset disabled={pending || confirm} className={layoutStyles.stackSmall}>
          <legend className="sr-only">Datas do afastamento</legend>
          <div className={layoutStyles.formGrid}>
            <AbsenceDateFields
              start={start}
              end={end}
              onStart={value => setValue("start", value)}
              onEnd={value => setValue("end", value)}
              endState={openEnded ? "disabled" : "enabled"}
              startMin={initial?.startDate && min && initial.startDate < min ? initial.startDate : min}
              startMax={max}
              endMin={start}
              endMax={max}
            />
          </div>
          {withReason && <AbsenceReasonField value={reason} onChange={value => setValue("reason", value)} />}
          {allowOpen && <Check label={ABSENCE_OPEN_ENDED_LABEL} checked={openEnded} onChange={value => setValue("openEnded", value)} />}
        </fieldset>
      )}
      {!confirm && (
        <div className={layoutStyles.actions}>
          {!removeOnly && (
            <button type="submit" className={primaryClass} disabled={pending}>
              Salvar afastamento
            </button>
          )}
          {remove && (
            <button
              type="button"
              className={buttonClass}
              disabled={pending}
              onClick={() => {
                setConfirm(true);
                writing.reset();
                clearErrors();
              }}
            >
              Excluir afastamento
            </button>
          )}
        </div>
      )}
      {confirm && remove && (
        <div className={layoutStyles.stackSmall}>
          <p>Excluir este período de afastamento? Revise os dias liberados antes de publicar.</p>
          <div className={layoutStyles.actions}>
            <button type="button" className={buttonClass} disabled={pending} onClick={() => setConfirm(false)}>
              Manter afastamento
            </button>
            <button type="button" className={primaryClass} disabled={pending} onClick={() => perform(remove, "Afastamento excluído.")}>
              Confirmar exclusão
            </button>
          </div>
        </div>
      )}
      {pending && <p role="status">Salvando…</p>}
      {message && <p role="status">{message}</p>}
      {error && (
        <p role="alert" className={textStyles.errorText}>
          {error}
        </p>
      )}
    </form>
  );
}
