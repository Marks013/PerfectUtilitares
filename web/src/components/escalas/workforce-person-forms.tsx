"use client";

import { useState, type SubmitEvent } from "react";
import { addDays } from "@/lib/escalas/dates";
import type { EscalaJourneyChoice } from "@/lib/escalas/journey";
import { escalaAbsenceReasonLabels, type EscalaAbsenceReason } from "@/lib/escalas/types";
import { ABSENCE_OPEN_ENDED_LABEL, AbsenceDateFields } from "./absence-date-fields";
import { AbsenceReasonField } from "./absence-reason-field";
import { buttonClass, Check, controlClass, Field, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { JourneyOptions } from "./workforce-journey";
import type { WorkforceAbsence, WorkforceChange, WorkforceEmployeeSex, WorkforcePerson } from "./workforce-panel-client";

export type Mutate = (command: WorkforceChange) => Promise<boolean>;
const labelDate = (iso: string) => iso.split("-").reverse().join("/");
const value = (form: FormData, field: string) => String(form.get(field) ?? "").trim();
export const parseSex = (value: string): WorkforceEmployeeSex | undefined => value === "M" || value === "F" ? value : undefined;

export function EmployeeSexOptions() {
  return <><option value="">Selecione</option><option value="F">Feminino</option><option value="M">Masculino</option></>;
}

export function PersonForm({ person, disabled, mutate, canEditSex = false, onCreated }:
  { person?: WorkforcePerson; disabled: boolean; mutate: Mutate; canEditSex?: boolean; onCreated?: (registration: string) => void }) {
  const current = person?.employee;
  const canSetSex = !current || canEditSex;
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = value(data, "name"), sector = value(data, "sector"), role = value(data, "role"), activeFrom = value(data, "activeFrom");
    const sex = canSetSex ? parseSex(value(data, "sex")) : undefined;
    const registration = current?.registration ?? value(data, "registration");
    if (!name || !registration) return;
    if (current) {
      if (await mutate({ action: "UPDATE_PERSON", registration, name, sector, role,
        ...(activeFrom ? { activeFrom } : {}), ...(sex ? { sex } : {}) })) form.reset();
    }
    else if (activeFrom && sex && await mutate({ action: "CREATE_PERSON", registration, name, sector, role, activeFrom, sex,
      journey: value(data, "journey") as EscalaJourneyChoice })) {
      form.reset();
      onCreated?.(registration);
    }
  }
  return <form onSubmit={submit} className={styles.stackSmall}>
    {!current && <p className={styles.muted}>Depois de cadastrar, a ficha abre para você conferir os dados e definir o horário padrão.</p>}
    <div className={styles.formGrid}>
      <Field label="Matrícula" hint={current ? "A matrícula identifica o colaborador e não pode ser alterada." : undefined}>
        {id => <input id={id} name="registration" className={controlClass} required inputMode="numeric" pattern="[0-9]{1,60}" maxLength={60} readOnly={Boolean(current)} defaultValue={current?.registration ?? ""} disabled={disabled} />}
      </Field>
      <Field label="Nome">{id => <input id={id} name="name" className={controlClass} required maxLength={160} defaultValue={current?.name ?? ""} disabled={disabled} />}</Field>
      <Field label="Setor">{id => <input id={id} name="sector" className={controlClass} maxLength={160} defaultValue={current?.sector ?? ""} disabled={disabled} />}</Field>
      <Field label="Cargo">{id => <input id={id} name="role" className={controlClass} maxLength={160} defaultValue={current?.role ?? ""} disabled={disabled} />}</Field>
      <Field label="Sexo cadastral" hint={canSetSex ? "Use a informação registrada no RH." : "A edição deste dado é reservada ao administrador."}>
        {(id, a11y) => <select id={id} {...a11y} name="sex" className={controlClass} required={canSetSex && (!current || Boolean(current.sex))}
          defaultValue={current?.sex ?? ""} disabled={disabled || !canSetSex}><EmployeeSexOptions /></select>}
      </Field>
      <Field label="Data de admissão">
        {id => <input id={id} name="activeFrom" className={controlClass} type="date" min="1900-01-01" max="2099-12-31"
          required={!current || Boolean(current.activeFrom)} defaultValue={current?.activeFrom ?? ""} disabled={disabled} />}
      </Field>
      {!current && <Field label="Jornada">{id => <select id={id} name="journey" className={controlClass} defaultValue="42H" disabled={disabled}><JourneyOptions /></select>}</Field>}
    </div>
    <div className={styles.actions}><button type="submit" className={primaryClass} disabled={disabled}>{current ? "Salvar dados do colaborador" : "Cadastrar colaborador"}</button></div>
  </form>;
}

export function PersonAbsences({ person, absences, disabled, mutate }: {
  person: WorkforcePerson; absences: WorkforceAbsence[]; disabled: boolean; mutate: Mutate;
}) {
  const { registration, name } = person.employee;
  const [editing, setEditing] = useState<WorkforceAbsence>();
  const [removal, setRemoval] = useState<WorkforceAbsence>();
  return (
    <div className={styles.stackSmall}>
      {absences.length ? <ul className={styles.stackSmall}>{[...absences].sort((a, b) => b.startDate.localeCompare(a.startDate)).map(absence =>
        <li className={styles.feedback} key={absence.startDate}>
          <p><strong>{labelDate(absence.startDate)}</strong> {absence.endDate ? `a ${labelDate(absence.endDate)}` : "· Retorno indefinido"} · {absence.source === "MANUAL" ? "Manual" : "Importado"}
            {absence.reason && <> · {escalaAbsenceReasonLabels[absence.reason]}</>}</p>
          {!absence.endDate && <ReturnForm absence={absence} disabled={disabled} mutate={mutate} />}
          <div className={styles.actions}>
            <button type="button" className={buttonClass} disabled={disabled} onClick={() => { setEditing(absence); setRemoval(undefined); }}>Editar intervalo</button>
            <button type="button" className={buttonClass} disabled={disabled} onClick={() => { setRemoval(absence); setEditing(undefined); }}>Excluir intervalo</button>
          </div>
          {removal?.startDate === absence.startDate && <div className={styles.actions}>
            <p>Excluir este afastamento de {name}, iniciado em {labelDate(absence.startDate)}?</p>
            <button type="button" className={buttonClass} disabled={disabled} onClick={() => setRemoval(undefined)}>Cancelar exclusão</button>
            <button type="button" className={primaryClass} disabled={disabled} onClick={async () => {
              if (await mutate({ action: "REMOVE_ABSENCE", registration, startDate: absence.startDate })) setRemoval(undefined);
            }}>Confirmar exclusão</button>
          </div>}
        </li>,
      )}</ul> : <p className={styles.muted}>Nenhum afastamento registrado.</p>}
      <AbsenceForm key={editing?.startDate ?? "new"} registration={registration} absence={editing} disabled={disabled} mutate={mutate} onCancel={() => setEditing(undefined)} />
    </div>
  );
}

export function PersonDismissal({ person, disabled, mutate }: { person: WorkforcePerson; disabled: boolean; mutate: Mutate }) {
  const { registration, name } = person.employee;
  const [dismiss, setDismiss] = useState(false);
  return (
    person.dismissedFrom ? <p>Primeiro dia sem vínculo: {labelDate(person.dismissedFrom)}.</p> : <form className={styles.stackSmall} onSubmit={event => {
      event.preventDefault();
      const dismissedFrom = value(new FormData(event.currentTarget), "dismissedFrom");
      if (!disabled && dismiss && dismissedFrom) void mutate({ action: "DISMISS_PERSON", registration, dismissedFrom });
    }}>
      <Field label="Primeiro dia sem vínculo" hint="O histórico e as publicações anteriores ficam preservados.">
        {id => <input id={id} name="dismissedFrom" className={controlClass} type="date" min={person.employee.activeFrom || undefined} required disabled={disabled} />}
      </Field>
      <Check label={`Confirmo o desligamento de ${name} na data informada.`} checked={dismiss} onChange={setDismiss} disabled={disabled} />
      <button type="submit" className={primaryClass} disabled={disabled || !dismiss}>Confirmar desligamento</button>
    </form>
  );
}

function AbsenceForm({ registration, absence, disabled, mutate, onCancel }: {
  registration: string; absence?: WorkforceAbsence; disabled: boolean; mutate: Mutate; onCancel: () => void;
}) {
  const [start, setStart] = useState(absence?.startDate ?? "");
  const [open, setOpen] = useState(absence?.endDate === null);
  const [end, setEnd] = useState(absence?.endDate ?? "");
  const [reason, setReason] = useState<EscalaAbsenceReason | "">(absence?.reason ?? "");
  const wrongEnd = Boolean(!open && end && start && end < start);
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !start || !reason || !open && (!end || wrongEnd)) return;
    if (await mutate({
      action: "SET_ABSENCE", registration, startDate: start, endDate: open ? null : end, reason,
      ...(absence ? { previousStartDate: absence.startDate } : {}),
    })) {
      setStart(""); setEnd(""); setReason(""); setOpen(false); onCancel();
    }
  }
  return <form className={styles.stackSmall} onSubmit={submit}>
    <h3 className={styles.sectionTitle}>{absence ? `Editar afastamento de ${labelDate(absence.startDate)}` : "Novo afastamento"}</h3>
    <div className={styles.formGrid}>
      <AbsenceDateFields start={start} end={end} onStart={setStart} onEnd={setEnd} disabled={disabled} endState={open ? "hidden" : "enabled"}
        endMin={start || undefined} endError={wrongEnd ? "Informe uma data igual ou posterior ao início." : undefined} />
    </div>
    <AbsenceReasonField value={reason} onChange={setReason} disabled={disabled} />
    <Check label={ABSENCE_OPEN_ENDED_LABEL} checked={open} onChange={setOpen} disabled={disabled} />
    <div className={styles.actions}>
      <button type="submit" className={primaryClass} disabled={disabled || !start || !reason || !open && (!end || wrongEnd)}>Salvar afastamento</button>
      {absence && <button type="button" className={buttonClass} disabled={disabled} onClick={onCancel}>Cancelar edição</button>}
    </div>
  </form>;
}

function ReturnForm({ absence, disabled, mutate }: { absence: WorkforceAbsence; disabled: boolean; mutate: Mutate }) {
  return <form className={styles.stackSmall} onSubmit={event => {
    event.preventDefault();
    const returnDate = value(new FormData(event.currentTarget), "returnDate");
    if (!disabled && returnDate) void mutate({ action: "SET_RETURN_DATE", registration: absence.registration, startDate: absence.startDate, returnDate });
  }}>
    <Field label={`Data de retorno · afastamento de ${labelDate(absence.startDate)}`} hint="Informe o primeiro dia disponível para trabalhar.">
      {id => <input id={id} name="returnDate" type="date" className={controlClass} min={addDays(absence.startDate, 1)} required disabled={disabled} />}
    </Field>
    <button type="submit" className={buttonClass} disabled={disabled}>Registrar retorno</button>
  </form>;
}
