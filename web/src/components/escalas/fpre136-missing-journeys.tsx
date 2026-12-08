"use client";

import { useId, useState } from "react";
import type { TurnoCatalogEntryDto } from "@/lib/escalas/shift-catalog/contracts";
import { readTurnoClockMarks } from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { catalogPost } from "./shift-catalog/client";
import { useCatalogTask } from "./shift-catalog/use-catalog-task";

function workPeriods(value: string) {
  const [entry, exit, resume, end] = value.split(" ");
  return `${entry}–${exit}${resume === "00:00" && end === "00:00" ? "" : ` / ${resume}–${end}`}`;
}

export function Fpre136MissingJourneys({ missing, creatable, disabled, onCancel }: {
  missing: readonly string[]; creatable: readonly string[]; disabled: boolean; onCancel: () => void;
}) {
  const titleId = useId();
  const task = useCatalogTask();
  const [pending, setPending] = useState<string | null>(null);
  const [created, setCreated] = useState<ReadonlyMap<string, number>>(() => new Map());
  const canCreate = new Set(creatable);
  const busy = disabled || Boolean(task.busy);
  const selected = pending && missing.includes(pending) && canCreate.has(pending) && !created.has(pending) ? pending : null;

  async function create() {
    if (busy || !selected) return;
    const markings = readTurnoClockMarks(selected);
    if (!markings) return;
    await task.run("Cadastrando jornada…", async signal => {
      const entry = await catalogPost<TurnoCatalogEntryDto>("/api/escalas/turnos", { action: "CREATE_CATALOG", markings }, signal);
      if (!Number.isInteger(entry.code) || entry.code < 1500 || !Array.isArray(entry.markings) || entry.markings.join(" ") !== selected) {
        throw new Error("Não foi possível confirmar o código retornado. Confira novamente o arquivo antes de tentar outra vez.");
      }
      return entry.code;
    }, code => { setCreated(previous => new Map(previous).set(selected, code)); setPending(null); }, { focusOnError: true });
  }

  if (!missing.length) return null;
  return <section aria-labelledby={titleId} data-import-blockers tabIndex={-1} className={`${styles.stackSmall} ${styles.feedbackFocus}`}>
    <h4 id={titleId} className={styles.sectionTitle}>Horários sem código correspondente</h4>
    <p>Você pode cadastrar aqui jornadas novas de 08:24 que estejam dentro das regras. Para os outros horários, confira as marcações ou regularize o código na Base Global, em <strong>Códigos de turno da empresa</strong>. Depois, confira o arquivo de novo.</p>
    <ul>{missing.map(markings => <li key={markings}>
      {workPeriods(markings)}{" "}
      {created.has(markings) ? <strong>Código {created.get(markings)} cadastrado. Confira o arquivo novamente.</strong>
        : canCreate.has(markings) && selected !== markings && <button type="button" className={buttonClass} disabled={busy || Boolean(selected)}
          onClick={() => { task.setError(""); setPending(markings); }} aria-label={`Criar jornada de 08:24: ${workPeriods(markings)}`}>Criar jornada de 08:24</button>}
    </li>)}</ul>
    {selected && <div className={styles.stackSmall}>
      <p>Cadastrar <strong>{workPeriods(selected)}</strong> com um código automático no catálogo global? O código ficará no catálogo mesmo se você cancelar a importação.</p>
      <button type="button" className={primaryClass} disabled={busy} onClick={() => void create()}>Confirmar cadastro no catálogo</button>
      <button type="button" className={buttonClass} disabled={busy} onClick={() => { task.setError(""); setPending(null); }}>Voltar sem cadastrar</button>
    </div>}
    {task.busy && <p role="status">{task.busy}</p>}
    {task.error && <div role="alert" tabIndex={-1} ref={task.errorRef} className={styles.feedbackFocus}>{task.error}</div>}
    <button type="button" className={buttonClass} disabled={busy} onClick={onCancel}>Cancelar importação</button>
  </section>;
}
