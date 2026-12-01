"use client";

import { useState } from "react";
import { isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { effectiveScheduleMode } from "@/lib/escalas/fpre136-schedule";
import { maximumMealMinutes } from "@/lib/escalas/labor-rules";
import type { TurnoCatalogPageDto, TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import { clockMinutes, fitsTurnoWorkBlockLimit, markingsFromShift, readTurnoClockMarks, TURNO_WORK_BLOCK_LIMIT_CLOCK, turnoClockMealIssue, turnoClockWorkMinutes } from "@/lib/escalas/shift-catalog/domain";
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

function shiftRestriction(shift: WorkforceBranchShift, today: string) {
  const geometry = markingsFromShift(shift);
  const marks = geometry.ok && readTurnoClockMarks(geometry.markings.join(" "));
  if (!marks || shift.segments[0].start < 300 || (shift.segments.at(-1)?.end ?? 0) > 1320) return "Vigência deve ser conferida no planejamento";
  if (!fitsTurnoWorkBlockLimit(marks)) return `Período superior a ${TURNO_WORK_BLOCK_LIMIT_CLOCK}`;
  if (turnoClockMealIssue(marks)) return "Intervalo abaixo do mínimo";
  const [before, after] = turnoClockWorkMinutes(marks);
  if (before + after > 360 && after && Number(clockMinutes(marks[2])) - Number(clockMinutes(marks[1])) > maximumMealMinutes({}, today)) return "Intervalo superior a 02:00";
  return null;
}

export function WorkforceShifts({ person, absences, shifts, canEdit, disabled, mutate }: {
  person?: WorkforcePerson;
  absences: WorkforceAbsence[];
  shifts: WorkforceBranchShift[];
  canEdit: boolean;
  disabled: boolean;
  mutate: (command: WorkforceChange) => Promise<boolean>;
}) {
  const [shiftId, setShiftId] = useState("");
  const [review, setReview] = useState(false);
  const employee = person?.employee;
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const unavailable = person ? restriction(person, absences, today) : null;
  const byId = new Map(shifts.map(shift => [shift.id, shift]));
  const options = [...shifts].filter(shift => shift.segments.some(segment => segment.kind === "WORK"))
    .sort((a, b) => a.segments[0].start - b.segments[0].start || shiftLabel(a).localeCompare(shiftLabel(b), "pt-BR"));
  const optionRestriction = new Map(options.map(shift => [shift.id, shiftRestriction(shift, today)]));
  const chosen = options.find(shift => shift.id === shiftId && !optionRestriction.get(shift.id));
  const fixed = employee?.fixedImportedShiftId ? byId.get(employee.fixedImportedShiftId) : undefined;
  const references = employee && [...new Set([...employee.shiftIds ?? [], ...employee.originalShiftIds ?? []])]
    .flatMap(id => { const shift = byId.get(id); return shift ? [shiftLabel(shift)] : []; });
  const assignable = options.some(shift => !optionRestriction.get(shift.id));
  const mayEdit = Boolean(canEdit && person && !unavailable && assignable);
  const mayConfirm = Boolean(mayEdit && chosen && !disabled);

  async function confirm() {
    if (!mayConfirm || !review || !employee || !chosen) return;
    setReview(false);
    await mutate({ action: "SET_PERSON_SHIFT", registration: employee.registration, shiftId: chosen.id });
  }

  return <details>
    <summary className={styles.disclosureTrigger}>Horário padrão e turnos da filial</summary>
    <div className={styles.stackSmall}>
      <p className={styles.muted}>O horário padrão é salvo na base da filial. Sincronize os rascunhos para usar a nova referência. Os planejamentos publicados não mudam.</p>
      {!options.length ? <p>Nenhum horário foi encontrado na base desta filial.</p> : <details>
        <summary className={styles.disclosureTrigger}>Ver horários da filial ({options.length})</summary>
        <ul className={styles.stackSmall}>{options.map(shift => <li key={shift.id}>{shiftLabel(shift)}</li>)}</ul>
      </details>}
      {!person && <p className={styles.muted}>Selecione um colaborador acima para consultar o horário padrão da pessoa.</p>}
      {employee && <p role="status">Horário de referência: {untimed(employee) ? "sem controle de horário"
        : fixed ? shiftLabel(fixed) : references?.length ? [...new Set(references)].join("; ") : "nenhum horário definido"}.</p>}
      {person && (unavailable || !canEdit) && <p className={styles.muted}>{unavailable ?? "Seu acesso permite consultar, mas não alterar o horário padrão."}</p>}
      {person && canEdit && !unavailable && !assignable && <p className={styles.muted}>Nenhum horário desta filial atende às regras para definir um padrão.</p>}
      {mayEdit && <form className={styles.stackSmall} onSubmit={event => { event.preventDefault(); if (mayConfirm) setReview(true); }}>
        <Field label="Novo horário padrão" hint="Escolha um dos horários cadastrados na base desta filial.">
          {id => <select id={id} className={controlClass} value={shiftId} disabled={disabled} required
            onChange={event => { setShiftId(event.target.value); setReview(false); }}>
            <option value="">Selecione o horário</option>
            {options.map(shift => {
              const reason = optionRestriction.get(shift.id);
              return <option key={shift.id} value={shift.id} disabled={Boolean(reason)}>{shiftLabel(shift)}{reason && ` — ${reason}`}</option>;
            })}
          </select>}
        </Field>
        {review && chosen ? <div className={styles.stackSmall}>
          <p role="status">Salvar {shiftLabel(chosen)} como horário padrão de {employee?.name}?</p>
          <div className={styles.actions}>
            <button type="button" className={primaryClass} disabled={!mayConfirm} onClick={() => void confirm()}>Confirmar horário padrão</button>
            <button type="button" className={buttonClass} disabled={disabled} onClick={() => setReview(false)}>Cancelar alteração</button>
          </div>
        </div> : <button type="submit" className={buttonClass} disabled={!mayConfirm}>Conferir horário padrão</button>}
      </form>}
    </div>
  </details>;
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
    <summary className={styles.disclosureTrigger}>Cadastrar horário na filial</summary>
    <div className={styles.stackSmall}>
      <p className={styles.muted}>O horário fica disponível apenas nesta filial. O cadastro não atribui o horário a ninguém.</p>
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

export function WorkforceBranchCatalog({ branchCode, disabled, mutate }: {
  branchCode: string; disabled: boolean; mutate: (command: WorkforceChange) => Promise<boolean>;
}) {
  const task = useCatalogTask();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState<TurnoCatalogPageDto | null>(null);
  const [catalogCode, setCatalogCode] = useState("");
  const options = page?.entries.filter(entry => !entry.archived) ?? [];
  const selected = options.find(entry => String(entry.code) === catalogCode);
  const busy = disabled || Boolean(task.busy);

  async function consult(cursor?: string) {
    if (busy) return;
    setCatalogCode("");
    setPage(null);
    const query = new URLSearchParams({ search: search.trim(), limit: "20" });
    if (cursor) query.set("cursor", cursor);
    await task.run("Consultando horários da empresa…", signal =>
      catalogRequest<TurnoCatalogPageDto>(`/api/escalas/turnos?${query}`, { signal }), setPage, { focusOnError: true });
  }

  async function add() {
    if (busy || !selected) return;
    setPage(null);
    setCatalogCode("");
    await mutate({ action: "ADD_BRANCH_SHIFT", catalogCode: selected.code, expectedMarkings: selected.markings, confirm: true });
  }

  return <details className={styles.disclosure}>
    <summary className={styles.disclosureTrigger}>Disponibilizar horário da empresa nesta filial</summary>
    <div className={styles.stackSmall}>
      <p className={styles.muted}>Filial {branchCode}. Esta ação oferece um horário já cadastrado para novas escolhas nesta filial. Não atribui o horário a ninguém.</p>
      <form className={styles.stackSmall} onSubmit={event => { event.preventDefault(); void consult(); }}>
        <Field label="Buscar no catálogo da empresa" hint="Busque pelas marcações ou deixe em branco para listar.">
          {id => <input id={id} className={controlClass} disabled={busy} value={search} maxLength={48}
            onChange={event => { setSearch(event.target.value); setPage(null); setCatalogCode(""); }} />}
        </Field>
        <button type="submit" className={buttonClass} disabled={busy}>Consultar horários da empresa</button>
      </form>
      {task.busy && <p role="status">{task.busy}</p>}
      {task.error && <div ref={task.errorRef} role="alert" tabIndex={-1} className={styles.errorText}>{task.error}</div>}
      {page && (!options.length ? <p role="status">Nenhum horário ativo nesta página.</p> :
        <Field label="Horário da empresa para disponibilizar">
          {id => <select id={id} className={controlClass} value={catalogCode} disabled={busy} onChange={event => setCatalogCode(event.target.value)}>
            <option value="">Selecione pelas marcações</option>
            {options.map(entry => <option key={entry.code} value={String(entry.code)}>{catalogClockLabel(entry.markings)}</option>)}
          </select>}
        </Field>)}
      {page?.nextCursor && <button type="button" className={buttonClass} disabled={busy}
        onClick={() => void consult(page.nextCursor ?? undefined)}>Próxima página de horários da empresa</button>}
      {selected && <div className={styles.stackSmall}>
        <p role="status">Disponibilizar {catalogClockLabel(selected.markings)} para a filial {branchCode}?</p>
        <div className={styles.actions}>
          <button type="button" className={primaryClass} disabled={busy} onClick={() => void add()}>Confirmar disponibilidade</button>
          <button type="button" className={buttonClass} disabled={busy} onClick={() => setCatalogCode("")}>Cancelar seleção</button>
        </div>
      </div>}
    </div>
  </details>;
}
