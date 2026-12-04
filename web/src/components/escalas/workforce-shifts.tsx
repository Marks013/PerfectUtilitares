"use client";

import { useState } from "react";
import { isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { effectiveScheduleMode } from "@/lib/escalas/fpre136-schedule";
import { maximumMealMinutes } from "@/lib/escalas/labor-rules";
import type { TurnoCatalogPageDto, TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import { clockMinutes, fitsTurnoWorkBlockLimit, readTurnoClockMarks, TURNO_WORK_BLOCK_LIMIT_CLOCK, turnoClockMealIssue, turnoClockWorkMinutes } from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, controlClass, Field, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { catalogRequest } from "./shift-catalog/client";
import { useCatalogTask } from "./shift-catalog/use-catalog-task";
import type { WorkforceAbsence, WorkforceBranchShift, WorkforceChange, WorkforcePerson } from "./workforce-panel-client";
import { clock } from "./workspace-model";

function shiftLabel(shift: WorkforceBranchShift) {
  const periods = shift.segments.filter(segment => segment.kind === "WORK");
  const minutes = periods.reduce((sum, { start, end }) => sum + end - start, 0);
  const ranges = periods.length ? periods.map(({ start, end }) => `${clock(start)}–${clock(end)}`).join(" / ") : "Sem período de trabalho";
  return `${ranges} · ${clock(minutes)} de trabalho`;
}

function importedClockLabel(reference: string) {
  if (!reference.trim()) return "Sem marcações no arquivo";
  const periods = reference.trim().split(/\s*\/\s*/).filter(period => !/^00:00\s*-\s*00:00$/.test(period));
  return periods.length ? periods.join(" / ") : "Sem expediente";
}

function restriction(person: WorkforcePerson, absences: WorkforceAbsence[], today: string) {
  if (person.listed === false || person.dismissedFrom && person.dismissedFrom <= today
    || person.employee.activeFrom && person.employee.activeFrom > today) return "Colaborador fora da equipe ativa.";
  if (!isEscalaPlanningParticipant(person.employee)) return "Colaborador fora do planejamento da filial.";
  if (untimed(person.employee)) return "Colaborador sem controle de horário.";
  if (absences.some(item => item.registration === person.employee.registration && item.startDate <= today && (!item.endDate || item.endDate >= today))) {
    return "Colaborador em afastamento vigente.";
  }
  return null;
}

const untimed = (person: WorkforcePerson["employee"]) => effectiveScheduleMode(person) === "UNTIMED"
  || /^00:00(?:\s*(?:[-/]\s*)?00:00){3}$/.test(person.sourceSchedule?.weekday.trim() ?? "");

function shiftRestriction(marks: TurnoClockMarks, today: string) {
  const start = clockMinutes(marks[0]), end = clockMinutes(marks[marks[3] === "00:00" ? 1 : 3]);
  if (!readTurnoClockMarks(marks.join(" ")) || start === null || end === null || start < 300 || end > 1320) return "Vigência deve ser conferida no planejamento";
  if (!fitsTurnoWorkBlockLimit(marks)) return `Período superior a ${TURNO_WORK_BLOCK_LIMIT_CLOCK}`;
  if (turnoClockMealIssue(marks)) return "Intervalo abaixo do mínimo";
  const [before, after] = turnoClockWorkMinutes(marks);
  if (before + after > 360 && after && Number(clockMinutes(marks[2])) - Number(clockMinutes(marks[1])) > maximumMealMinutes({}, today)) return "Intervalo superior a 02:00";
  return null;
}

export function WorkforceShifts({ branchCode, person, absences, shifts, canEdit, disabled, mutate }: {
  branchCode: string;
  person: WorkforcePerson;
  absences: WorkforceAbsence[];
  shifts: WorkforceBranchShift[];
  canEdit: boolean;
  disabled: boolean;
  mutate: (command: WorkforceChange) => Promise<boolean>;
}) {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState<TurnoCatalogPageDto | null>(null);
  const [code, setCode] = useState("");
  const [review, setReview] = useState(false);
  const task = useCatalogTask();
  const { employee } = person;
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const unavailable = restriction(person, absences, today);
  const byId = new Map(shifts.map(shift => [shift.id, shift]));
  const options = page?.entries.filter(shift => !shift.archived) ?? [];
  const optionRestriction = new Map(options.map(shift => [shift.code, shiftRestriction(shift.markings, today)]));
  const chosen = options.find(shift => String(shift.code) === code && !optionRestriction.get(shift.code));
  const fixed = employee.fixedImportedShiftId ? byId.get(employee.fixedImportedShiftId) : undefined;
  const references = [...new Set([...employee.shiftIds ?? [], ...employee.originalShiftIds ?? []])]
    .flatMap(id => { const shift = byId.get(id); return shift ? [shiftLabel(shift)] : []; });
  const mayEdit = canEdit && !unavailable;
  const busy = disabled || Boolean(task.busy);
  const mayConfirm = Boolean(mayEdit && chosen && !busy);

  async function consult(cursor?: string) {
    if (!mayEdit || busy) return;
    setCode(""); setReview(false); setPage(null);
    const query = new URLSearchParams({ branchCode, search: search.trim(), limit: "20" });
    if (cursor) query.set("cursor", cursor);
    await task.run("Consultando catálogo global…", signal =>
      catalogRequest<TurnoCatalogPageDto>(`/api/escalas/turnos?${query}`, { signal }), setPage, { focusOnError: true });
  }

  async function confirm() {
    if (!mayConfirm || !review || !chosen) return;
    setReview(false);
    await mutate({ action: "SET_PERSON_SHIFT", registration: employee.registration, catalogCode: chosen.code, expectedMarkings: chosen.markings });
  }

  return <section className={`${styles.disclosure} ${styles.stackSmall}`} aria-label="Horários do colaborador">
    <h4 className={styles.fieldLabel}>Horários do colaborador</h4>
    <dl className={styles.formGrid}>
      {employee.sourceSchedule && <div>
        <dt className={styles.fieldLabel}>Referência do RH (FPRE136)</dt>
        <dd className={styles.muted}>Dias úteis · {untimed(employee) ? "Sem controle de horário" : importedClockLabel(employee.sourceSchedule.weekday)}</dd>
        <dd className={styles.muted}>Sábado · {importedClockLabel(employee.sourceSchedule.saturday)}</dd>
      </div>}
      <div>
        <dt className={styles.fieldLabel}>Horário padrão do colaborador</dt>
        <dd className={styles.muted}>{untimed(employee) ? "Sem controle de horário"
          : fixed ? shiftLabel(fixed) : references.length ? [...new Set(references)].join("; ") : "Nenhum horário definido"}</dd>
      </div>
    </dl>
    <p className={styles.muted}>Confira a proposta do mês em Montar escala.</p>
    {(unavailable || !canEdit) && <p className={styles.muted}>{unavailable ?? "Seu acesso permite consultar o horário padrão."}</p>}
    {mayEdit && <details>
      <summary className={styles.disclosureTrigger}>{fixed ? "Alterar horário padrão" : "Definir horário padrão"}</summary>
      <div className={styles.stackSmall}>
        <p className={styles.muted}>Escolha um horário do catálogo para este colaborador. Sincronize os rascunhos para usar esse horário como padrão na geração de folgas.</p>
        <form className={styles.stackSmall} onSubmit={event => { event.preventDefault(); void consult(); }}>
          <Field label="Buscar no catálogo global" hint="Busque pelo código ou pelas marcações. Em branco, lista os turnos ativos.">
            {id => <input id={id} type="search" className={controlClass} value={search} maxLength={48} disabled={busy}
              onChange={event => { setSearch(event.target.value); setPage(null); setCode(""); setReview(false); }} />}
          </Field>
          <button type="submit" className={buttonClass} disabled={busy}>Buscar horários</button>
        </form>
        {task.busy && <p role="status">{task.busy}</p>}
        {task.error && <div ref={task.errorRef} role="alert" tabIndex={-1} className={styles.errorText}>{task.error}</div>}
        {page && (!options.length ? <p role="status">Nenhum turno ativo encontrado.</p> :
          <Field label="Novo horário padrão">
            {id => <select id={id} className={controlClass} value={code} disabled={busy}
              onChange={event => { setCode(event.target.value); setReview(false); }}>
              <option value="">Selecione o horário</option>
              {options.map(shift => {
                const reason = optionRestriction.get(shift.code);
                return <option key={shift.code} value={String(shift.code)} disabled={Boolean(reason)}>{shift.code} · {catalogClockLabel(shift.markings)}{reason && ` — ${reason}`}</option>;
              })}
            </select>}
          </Field>)}
        {page?.nextCursor && <button type="button" className={buttonClass} disabled={busy}
          onClick={() => void consult(page.nextCursor ?? undefined)}>Próxima página</button>}
        {review && chosen ? <div className={styles.stackSmall}>
          <p role="status">Salvar {chosen.code} · {catalogClockLabel(chosen.markings)} como horário padrão de {employee.name}?</p>
          <div className={styles.actions}>
            <button type="button" className={primaryClass} disabled={!mayConfirm} onClick={() => void confirm()}>Confirmar horário padrão</button>
            <button type="button" className={buttonClass} disabled={disabled} onClick={() => setReview(false)}>Cancelar alteração</button>
          </div>
        </div> : chosen && <button type="button" className={buttonClass} disabled={!mayConfirm} onClick={() => setReview(true)}>Conferir horário padrão</button>}
      </div>
    </details>}
  </section>;
}

function catalogClockLabel(marks: TurnoClockMarks) {
  const [first, last] = turnoClockWorkMinutes(marks);
  return `${marks[0]}–${marks[1]}${last ? ` / ${marks[2]}–${marks[3]}` : ""} · ${clock(first + last)} de trabalho`;
}

export function WorkforceNewBranchShift({ disabled, mutate }: {
  disabled: boolean; mutate: (command: WorkforceChange) => Promise<boolean>;
}) {
  const [input, setInput] = useState("");
  const [review, setReview] = useState(false);
  const trimmed = input.trim();
  const marks = readTurnoClockMarks(trimmed.split(/\s+/).length === 2 ? `${trimmed} 00:00 00:00` : trimmed);

  async function save() {
    if (disabled || !review || !marks) return;
    setReview(false);
    if (await mutate({ action: "CREATE_BRANCH_SHIFT", markings: marks, confirm: true })) setInput("");
  }

  return <details className={styles.disclosure}>
    <summary className={styles.disclosureTrigger}>Cadastrar horário no catálogo global</summary>
    <div className={styles.stackSmall}>
      <p className={styles.muted}>O turno recebe um código único e fica disponível para todas as filiais. O cadastro não atribui o horário a ninguém.</p>
      <form className={styles.stackSmall} onSubmit={event => { event.preventDefault(); if (!disabled) setReview(true); }}>
        <Field label="Marcações do horário" hint="Exemplo: 08:00 12:00 14:00 18:24. Se não houver intervalo, informe apenas entrada e saída.">
          {id => <input id={id} className={controlClass} value={input} disabled={disabled} required maxLength={35}
            onChange={event => { setInput(event.target.value); setReview(false); }} />}
        </Field>
        {review && !marks && <p role="alert" className={styles.errorText}>Informe as marcações em ordem, no formato HH:MM.</p>}
        {review && marks ? <div className={styles.stackSmall}>
          <p role="status">Cadastrar {catalogClockLabel(marks)}?</p>
          <div className={styles.actions}>
            <button type="button" className={primaryClass} disabled={disabled} onClick={() => void save()}>Confirmar cadastro do horário</button>
            <button type="button" className={buttonClass} disabled={disabled} onClick={() => setReview(false)}>Voltar</button>
          </div>
        </div> : <button type="submit" className={buttonClass} disabled={disabled || !trimmed}>Conferir novo horário</button>}
      </form>
    </div>
  </details>;
}
