"use client";

import { useState } from "react";
import type { TurnoCatalogEditableEntry, TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import { readTurnoClockMarks } from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, controlClass, Field, primaryClass } from "../controls";
import styles from "../escalas.module.css";
import { catalogPost } from "./client";
import type { useCatalogTask } from "./use-catalog-task";

const labels = ["Entrada", "Saída ou início do intervalo", "Retorno do intervalo", "Saída final"] as const;
const simpleClock = (marks: TurnoClockMarks) => marks[2] === "00:00" && marks[3] === "00:00";

/** Corrects the code or the clock of the listed entry. */
export function CatalogEntryEditor({ entry, disabled, task, onSaved, onCancel }: {
  entry: TurnoCatalogEditableEntry; disabled: boolean; task: ReturnType<typeof useCatalogTask>;
  onSaved: (value: TurnoCatalogEditableEntry) => void; onCancel: () => void;
}) {
  const [nextCode, setNextCode] = useState(String(entry.code));
  const [marks, setMarks] = useState<TurnoClockMarks>(() => simpleClock(entry.markings) ? [entry.markings[0], entry.markings[1], "", ""] : entry.markings);
  const [confirmed, setConfirmed] = useState(false);
  const busy = disabled || Boolean(task.busy);
  const [entered, left, returned, ended] = marks;
  const markings = readTurnoClockMarks([entered, left, returned || ended ? returned : "00:00", returned || ended ? ended : "00:00"].join(" "));
  const code = Number(nextCode);
  const changed = Boolean(markings && (code !== entry.code || markings.join(" ") !== entry.markings.join(" ")));

  async function save() {
    if (busy || !markings || !changed || !Number.isInteger(code) || code < 1 || !confirmed) return;
    await task.run("Salvando a alteração…", signal => catalogPost<TurnoCatalogEditableEntry>("/api/escalas/turnos",
      { action: "UPDATE_CATALOG_ENTRY", code: entry.code, nextCode: code, expectedMarkings: entry.markings, markings, confirm: true }, signal),
    onSaved, { focusOnError: true });
  }

  return <form className={styles.stackSmall} onSubmit={event => { event.preventDefault(); void save(); }}>
    <fieldset className={styles.stackSmall} disabled={busy}>
      <legend className={styles.sectionTitle}>Editar código {entry.code}</legend>
      <Field label="Novo código" hint={entry.source === "PAYROLL" ? "Folha: de 1 a 1499." : "Escalas: de 1500 a 9999."}>{id => <input
        id={id} className={controlClass} inputMode="numeric" maxLength={4} value={nextCode}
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
          importações e relatórios. Confira também o cadastro na folha, pois o sistema externo não é atualizado.</p>
        <label className={styles.check}>
          <input type="checkbox" className={styles.checkInput} checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
          <span>Conferi e autorizo a alteração.</span>
        </label>
      </>}
      <div className={styles.actions}>
        <button type="submit" className={primaryClass} disabled={!changed || !confirmed || !code}>Salvar alteração</button>
        <button type="button" className={buttonClass} onClick={onCancel}>Cancelar</button>
      </div>
    </fieldset>
  </form>;
}
