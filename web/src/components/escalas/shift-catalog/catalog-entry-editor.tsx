"use client";

import { useState } from "react";
import type { TurnoCatalogEditableEntry, TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import { readTurnoClockMarks } from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "../controls";
import styles from "../escalas.module.css";
import { catalogPost } from "./client";
import type { useCatalogTask } from "./use-catalog-task";

const endpoint = "/api/escalas/turnos";
const labels = ["Entrada", "Saída ou início do intervalo", "Retorno do intervalo", "Saída final"] as const;
const emptyMarks = ["", "", "", ""] as const;
const simpleClock = (marks: TurnoClockMarks) => marks[2] === "00:00" && marks[3] === "00:00";

export function CatalogEntryEditor({ disabled, task, onChange }: {
  disabled: boolean; task: ReturnType<typeof useCatalogTask>; onChange: () => void;
}) {
  const [query, setQuery] = useState("");
  const [entry, setEntry] = useState<TurnoCatalogEditableEntry | null>(null);
  const [nextCode, setNextCode] = useState("");
  const [marks, setMarks] = useState<TurnoClockMarks>(emptyMarks);
  const [confirmed, setConfirmed] = useState(false);
  const [notice, setNotice] = useState("");
  const busy = disabled || Boolean(task.busy);
  const [entered, left, returned, ended] = marks;
  const markings = readTurnoClockMarks([entered, left, returned || ended ? returned : "00:00", returned || ended ? ended : "00:00"].join(" "));
  const code = Number(nextCode);
  const changed = Boolean(entry && markings && (code !== entry.code || markings.join(" ") !== entry.markings.join(" ")));

  function fill(value: TurnoCatalogEditableEntry) {
    setEntry(value);
    setQuery(String(value.code));
    setNextCode(String(value.code));
    setMarks(simpleClock(value.markings) ? [value.markings[0], value.markings[1], "", ""] : value.markings);
    setConfirmed(false);
  }

  async function find() {
    if (busy || !/^\d{1,4}$/.test(query.trim())) return;
    setEntry(null);
    setNotice("");
    await task.run("Buscando o código…", signal => catalogPost<TurnoCatalogEditableEntry>(endpoint,
      { action: "FIND_CATALOG_ENTRY", code: Number(query) }, signal), fill, { focusOnError: true });
  }

  async function save() {
    if (busy || !entry || !markings || !changed || !Number.isInteger(code) || code < 1 || !confirmed) return;
    await task.run("Salvando a alteração…", signal => catalogPost<TurnoCatalogEditableEntry>(endpoint,
      { action: "UPDATE_CATALOG_ENTRY", code: entry.code, nextCode: code, expectedMarkings: entry.markings, markings, confirm: true }, signal),
    value => {
      fill(value);
      setNotice(`Código ${value.code} salvo com o horário ${value.markings.join(" ")}. Escalas já salvas não mudaram.`);
      onChange();
    }, { focusOnError: true });
  }

  return <details className={panelClass}>
    <summary className={styles.disclosureTrigger}>Alterar código ou horário de um turno</summary>
    <p className={styles.muted}>Somente administradores. Vale para códigos da folha (1 a 1499) e de Escalas (a partir de 1500).</p>
    <form className={styles.stackSmall} onSubmit={event => { event.preventDefault(); void find(); }}>
      <Field label="Código do turno">{id => <input id={id} className={controlClass} inputMode="numeric" maxLength={4} value={query} disabled={busy}
        onChange={event => { setQuery(event.target.value.replace(/\D/g, "")); setEntry(null); setNotice(""); }} />}</Field>
      <button type="submit" className={buttonClass} disabled={busy || !query}>Buscar código</button>
    </form>
    {entry && <form className={styles.stackSmall} onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset className={styles.stackSmall} disabled={busy}>
        <legend className={styles.sectionTitle}>Código {entry.code} · {entry.source === "PAYROLL" ? "folha" : "Escalas"}{entry.archived && " · Arquivado"}</legend>
        <p className={styles.muted}>Horário atual: {entry.markings.join(" ")}</p>
        <Field label="Novo código">{id => <input id={id} className={controlClass} inputMode="numeric" maxLength={4} value={nextCode}
          onChange={event => { setNextCode(event.target.value.replace(/\D/g, "")); setConfirmed(false); }} />}</Field>
        <div className={styles.formGrid}>
          {labels.map((label, index) => <Field key={label} label={label}>{id => <input id={id} className={controlClass} type="time" value={marks[index]}
            onChange={event => {
              const next = [...marks] as [string, string, string, string];
              next[index] = event.target.value;
              setMarks(next);
              setConfirmed(false);
            }} />}</Field>)}
        </div>
        {!markings && <p role="alert" className={styles.errorText}>Confira a ordem das marcações. Sem intervalo, preencha somente as duas primeiras.</p>}
        {changed && <>
          <p>Escalas já salvas, publicadas ou em rascunho, continuam com o código e o horário antigos. A mudança vale para novas escolhas,
            importações e arquivos TXT. Confira também o cadastro na folha, pois o sistema externo não é atualizado.</p>
          <label className={styles.check}>
            <input type="checkbox" className={styles.checkInput} checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
            <span>Conferi e autorizo a alteração.</span>
          </label>
        </>}
        <button type="submit" className={primaryClass} disabled={!changed || !confirmed || !code}>Salvar alteração</button>
      </fieldset>
    </form>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
