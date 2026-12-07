"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { addDays, isDate, operationalDates } from "@/lib/escalas/dates";
import { holidayRestDates } from "@/lib/escalas/holiday-rest";
import { escalaAbsenceReasonLabels, type EscalaAssignment, type EscalaEmployee, type EscalaInput } from "@/lib/escalas/types";
import { canDisplayEscalaAction, useEscalaClientAccess } from "./access-context";
import { absencePeriods } from "./absence-import";
import { buttonClass, Check, controlClass, Field, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { changeWorkforce, readWorkforce, type WorkforceChange, type WorkforceSnapshot } from "./workforce-panel-client";
import { displayDate } from "./workspace-model";
import type { AbsenceCommand } from "./workspace-team-actions";

type Period = { startDate: string; endDate: string | null };
type LocalChange = (command: AbsenceCommand) => Promise<boolean>;

function mayEditRosterAbsence(input: EscalaInput, person: EscalaEmployee, date: string, assignment?: EscalaAssignment) {
  return operationalDates(input).includes(date) && person.planningEnabled !== false
    && date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil)
    && assignment?.kind !== "HOLIDAY" && !input.policy.closedDates.includes(date) && !holidayRestDates(input).has(date)
    && !person.manualShiftByDate?.[date] && assignment?.locked !== true
    && (!assignment || assignment.kind === "ABSENCE" || assignment.locked === false);
}

export function branchAbsenceChange(registration: string, next: Period, previous?: Period): WorkforceChange {
  const { startDate, endDate } = next;
  if (previous?.endDate === null && endDate && startDate === previous.startDate) {
    return { action: "SET_RETURN_DATE", registration, startDate, returnDate: addDays(endDate, 1) };
  }
  return { action: "SET_ABSENCE", registration, startDate, endDate, ...(previous ? { previousStartDate: previous.startDate } : {}) };
}

export function RosterCellAbsence({ input, person, date, assignment, administrator, managed, legacyDays, onLocalChange, onGlobalChange }: {
  input: EscalaInput; person: EscalaEmployee; date: string; assignment?: EscalaAssignment;
  administrator: boolean; managed: boolean; legacyDays?: readonly [string, string][];
  onLocalChange?: LocalChange; onGlobalChange?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const access = useEscalaClientAccess();
  const legacy = managed && legacyDays?.some(([personId, day]) => personId === person.id && date === day);
  if (!canDisplayEscalaAction(access, "workspace.save", input.branchCode)
    || !canDisplayEscalaAction(access, "employee.manage", input.branchCode)
    || !mayEditRosterAbsence(input, person, date, assignment)) return null;
  const global = managed && !legacy;
  if (global ? !onGlobalChange : !onLocalChange) return null;
  const isAbsence = assignment?.kind === "ABSENCE";
  return <details className={styles.disclosure} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className={styles.disclosureTrigger}>{isAbsence ? "Conferir ou corrigir afastamento" : "Lançar afastamento"}</summary>
    {expanded && <div className={styles.disclosureBody}>
      {global && onGlobalChange
        ? <BranchAbsence branchCode={input.branchCode} person={person} date={date} existing={isAbsence} onChanged={onGlobalChange} />
        : onLocalChange && <DraftAbsence input={input} person={person} date={date} assignment={assignment} administrator={administrator}
          legacyDays={legacy ? legacyDays : undefined} onChanged={onLocalChange} />}
    </div>}
  </details>;
}

function DraftAbsence({ input, person, date, assignment, administrator, legacyDays, onChanged }: {
  input: EscalaInput; person: EscalaEmployee; date: string; assignment?: EscalaAssignment;
  administrator: boolean; legacyDays?: readonly [string, string][]; onChanged: LocalChange;
}) {
  const dates = operationalDates(input);
  const allowed = new Set(dates);
  const source = assignment?.absenceSource;
  const legacy = legacyDays && new Set(legacyDays.filter(([id]) => id === person.id).map(([, day]) => day));
  const period = assignment?.kind === "ABSENCE" ? absencePeriods(input.assignments.filter(day =>
    day.employeeId === person.id && day.locked !== true && day.absenceSource === source && day.absenceReason === assignment.absenceReason && allowed.has(day.date)
    && (!legacy || legacy.has(day.date)),
  )).find(range => range.startDate <= date && date <= range.endDate) : undefined;
  if (assignment?.kind === "ABSENCE" && (!period || !administrator && source !== "MANUAL")) {
    return <p className={styles.muted}>Afastamento importado ou protegido. Consulte a administração para corrigir o período.</p>;
  }
  const min = person.activeFrom > dates[0] ? person.activeFrom : dates[0];
  const last = dates.at(-1);
  const max = person.activeUntil && last && person.activeUntil < last ? person.activeUntil : last;
  const hint = assignment?.absenceReason ? `${escalaAbsenceReasonLabels[assignment.absenceReason]}. A alteração vale apenas para este rascunho.` : "A alteração vale apenas para este rascunho.";
  return <AbsencePeriodForm initial={period} date={date} min={min} max={max} removeOnly={Boolean(legacy)} hint={hint}
    save={async ({ startDate, endDate }) => {
      if (!endDate) return false;
      return onChanged(period
        ? { action: "UPDATE_ABSENCE", employeeId: person.id, startDate, endDate, previousStartDate: period.startDate, previousEndDate: period.endDate }
        : { action: "ADD_ABSENCE", employeeId: person.id, startDate, endDate });
    }}
    remove={period ? () => onChanged({ action: "REMOVE_ABSENCE", employeeId: person.id, startDate: period.startDate, endDate: period.endDate }) : undefined} />;
}

function BranchAbsence({ branchCode, person, date, existing, onChanged }: {
  branchCode: string; person: EscalaEmployee; date: string; existing: boolean; onChanged: () => void;
}) {
  const [snapshot, setSnapshot] = useState<WorkforceSnapshot>();
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const writer = useRef<AbortController | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: explicit retry and confirmed writes must re-read the authoritative revision.
  useEffect(() => {
    const reader = new AbortController();
    void readWorkforce(branchCode, reader.signal).then(value => {
      if (!reader.signal.aborted) setSnapshot(value);
    }).catch(cause => {
      if (!reader.signal.aborted) setLoadError(cause instanceof Error ? cause.message : "Não foi possível consultar os afastamentos da filial.");
    });
    return () => reader.abort();
  }, [branchCode, attempt]);
  useEffect(() => () => writer.current?.abort(), []);

  if (loadError) return <div className={styles.stackSmall}><p role="alert">{loadError}</p>
    <button type="button" className={buttonClass} onClick={() => { setLoadError(""); setAttempt(current => current + 1); }}>Tentar novamente</button>
  </div>;
  if (!snapshot) return <p role="status" className={styles.muted}>Consultando os afastamentos da filial…</p>;
  const { registration } = person;
  const member = snapshot.people.find(entry => entry.employee.registration === registration && entry.branchCode === branchCode);
  if (!member) return <p role="status" className={styles.muted}>A matrícula não consta mais nesta filial. Atualize a equipe para continuar.</p>;
  const covering = snapshot.absences.filter(item => item.registration === registration && item.startDate <= date && (!item.endDate || date <= item.endDate));
  if (covering.length > 1 || existing && covering.length === 0) {
    return <p role="status" className={styles.muted}>O afastamento exibido não corresponde a um único período da base. Confira os registros na área da equipe antes de editar.</p>;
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
      if (result.changed) {
        setSnapshot(undefined);
        setAttempt(current => current + 1);
        onChanged();
      }
      return true;
    } finally {
      if (writer.current === controller) writer.current = null;
    }
  }
  const hint = "A base da filial será atualizada. Rascunhos usam o novo período e escalas publicadas ficam preservadas.";
  return <AbsencePeriodForm initial={period} date={date} allowOpen min={member.employee.activeFrom || person.activeFrom}
    hint={period?.reason ? `${escalaAbsenceReasonLabels[period.reason]}. ${hint}` : hint}
    save={next => mutate(branchAbsenceChange(registration, next, period))}
    remove={period ? () => mutate({ action: "REMOVE_ABSENCE", registration, startDate: period.startDate }) : undefined} />;
}

function AbsencePeriodForm({ initial, date, min, max, allowOpen, removeOnly, hint, save, remove }: {
  initial?: Period; date: string; min?: string; max?: string; allowOpen?: boolean; removeOnly?: boolean; hint: string;
  save: (period: Period) => Promise<boolean>; remove?: () => Promise<boolean>;
}) {
  const [start, setStart] = useState(initial?.startDate ?? date);
  const [end, setEnd] = useState(initial?.endDate ?? date);
  const [openEnded, setOpenEnded] = useState(initial?.endDate === null);
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const busy = useRef(false);

  async function perform(operation: () => Promise<boolean>, success: string) {
    if (busy.current) return;
    busy.current = true;
    setPending(true); setMessage(""); setError("");
    try {
      if (await operation()) {
        setConfirm(false);
        setMessage(success);
      } else setError("A alteração não foi confirmada. Confira as mensagens do planejamento antes de tentar novamente.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Não foi possível salvar o afastamento."); }
    finally { busy.current = false; setPending(false); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirm || removeOnly) return;
    if (!isDate(start) || min && start < min && start !== initial?.startDate || max && start > max
      || !openEnded && (!isDate(end) || end < start || max && end > max)) {
      setError("Informe datas válidas dentro do período disponível para o colaborador.");
      return;
    }
    void perform(() => save({ startDate: start, endDate: openEnded ? null : end }), "Afastamento salvo.");
  }

  return <form className={styles.stackSmall} aria-label="Afastamento deste colaborador" onSubmit={submit}>
    <p className={styles.muted}>{hint}</p>
    {removeOnly && initial ? <p>Período anterior neste rascunho: {displayDate(initial.startDate)} a {initial.endDate ? displayDate(initial.endDate) : "sem fim informado"}.</p>
      : <fieldset disabled={pending || confirm} className={styles.stackSmall}>
        <legend className="sr-only">Datas do afastamento</legend>
        <div className={styles.formGrid}>
          <Field label="Início do afastamento">{id => <input id={id} type="date" className={controlClass} value={start} min={initial?.startDate && min && initial.startDate < min ? initial.startDate : min}
            max={max} required onChange={event => setStart(event.target.value)} />}</Field>
          <Field label="Último dia do afastamento">{id => <input id={id} type="date" className={controlClass} value={openEnded ? "" : end}
            min={start} max={max} disabled={openEnded} required={!openEnded} onChange={event => setEnd(event.target.value)} />}</Field>
        </div>
        {allowOpen && <Check label="Sem data de retorno" checked={openEnded} onChange={setOpenEnded} />}
      </fieldset>}
    {!confirm && <div className={styles.actions}>
      {!removeOnly && <button type="submit" className={primaryClass} disabled={pending}>Salvar afastamento</button>}
      {remove && <button type="button" className={buttonClass} disabled={pending} onClick={() => { setConfirm(true); setMessage(""); setError(""); }}>Excluir afastamento</button>}
    </div>}
    {confirm && remove && <div className={styles.stackSmall}>
      <p>Excluir este período de afastamento? Revise os dias liberados antes de publicar.</p>
      <div className={styles.actions}><button type="button" className={buttonClass} disabled={pending} onClick={() => setConfirm(false)}>Manter afastamento</button>
        <button type="button" className={primaryClass} disabled={pending} onClick={() => void perform(remove, "Afastamento excluído.")}>Confirmar exclusão</button></div>
    </div>}
    {pending && <p role="status">Salvando…</p>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className={styles.errorText}>{error}</p>}
  </form>;
}
