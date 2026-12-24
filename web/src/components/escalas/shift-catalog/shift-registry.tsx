"use client";

import { useState } from "react";
import type { TurnoCatalogEditableEntry, TurnoClockMarks, TurnoRegistryFilter, TurnoRegistryPageDto } from "@/lib/escalas/shift-catalog/contracts";
import { minutesClock, turnoClockWorkMinutes } from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, controlClass, Field, panelClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { CatalogEntryEditor } from "./catalog-entry-editor";
import { catalogPost, catalogRequest } from "./client";
import local from "./flow.module.css";
import type { useCatalogTask } from "./use-catalog-task";

const endpoint = "/api/escalas/turnos";
const filters: Record<TurnoRegistryFilter, string> = { ALL: "Todos", PAYROLL: "Folha (1 a 1499)", CATALOG: "Escalas (1500 em diante)", ARCHIVED: "Arquivados" };
type Pending = { code: number; action: "edit" | "archive" | "delete" };

export function durationLabel(marks: TurnoClockMarks) {
  const [before, after] = turnoClockWorkMinutes(marks);
  return after ? `${minutesClock(before)} + ${minutesClock(after)} = ${minutesClock(before + after)}` : minutesClock(before);
}

const clockLabel = ([entered, left, returned, ended]: TurnoClockMarks) =>
  returned === "00:00" && ended === "00:00" ? `${entered}–${left}` : `${entered}–${left} / ${returned}–${ended}`;

export function ShiftRegistry({ task }: { task: ReturnType<typeof useCatalogTask> }) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<TurnoRegistryFilter>("ALL");
  const [result, setResult] = useState<TurnoRegistryPageDto | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState("");
  const busy = Boolean(task.busy);

  function reset() {
    setResult(null);
    setPending(null);
    setNotice("");
  }

  async function consult(cursor?: string) {
    if (busy) return;
    const query = new URLSearchParams({ view: "registry", search: search.trim(), filter, ...(cursor ? { cursor } : {}) });
    setPending(null);
    setNotice("");
    await task.run("Consultando turnos…", signal => catalogRequest<TurnoRegistryPageDto>(`${endpoint}?${query}`, { signal }), setResult, {
      focusOnError: true,
    });
  }

  function finish(message: string, update: (entries: TurnoCatalogEditableEntry[]) => TurnoCatalogEditableEntry[], removed = 0) {
    setResult(previous => previous && { ...previous, total: previous.total - removed, entries: update(previous.entries) });
    setPending(null);
    setNotice(message);
  }

  async function changeArchived(entry: TurnoCatalogEditableEntry) {
    await task.run(
      "Atualizando horário…",
      signal => catalogPost<unknown>(endpoint, { action: "SET_CATALOG_ARCHIVED", code: entry.code, archived: !entry.archived, confirm: true }, signal),
      () =>
        finish(entry.archived ? `Código ${entry.code} disponível novamente.` : `Código ${entry.code} arquivado. As escalas salvas não mudaram.`, rows =>
          rows.map(row => (row.code === entry.code ? { ...row, archived: entry.archived ? undefined : true } : row)),
        ),
      { focusOnError: true },
    );
  }

  async function remove(entry: TurnoCatalogEditableEntry) {
    await task.run(
      "Conferindo o uso e excluindo…",
      signal =>
        catalogPost<{ code: number }>(
          endpoint,
          { action: "DELETE_CATALOG_ENTRY", code: entry.code, expectedMarkings: entry.markings, confirm: true },
          signal,
          40_000,
        ),
      () => finish(`Código ${entry.code} excluído.`, rows => rows.filter(row => row.code !== entry.code), 1),
      { focusOnError: true },
    );
  }

  return (
    <details className={panelClass} open>
      <summary className={disclosureStyles.disclosureTrigger}>Turnos cadastrados: consultar, editar e excluir</summary>
      <form
        className={layoutStyles.stackSmall}
        onSubmit={event => {
          event.preventDefault();
          void consult();
        }}
      >
        <div className={layoutStyles.formGrid}>
          <Field label="Buscar por código ou horário" hint="Sem busca, mostra todos.">
            {id => (
              <input
                id={id}
                className={controlClass}
                value={search}
                maxLength={48}
                disabled={busy}
                onChange={event => {
                  setSearch(event.target.value);
                  reset();
                }}
              />
            )}
          </Field>
          <Field label="Mostrar">
            {id => (
              <select
                id={id}
                className={controlClass}
                value={filter}
                disabled={busy}
                onChange={event => {
                  setFilter(event.target.value as TurnoRegistryFilter);
                  reset();
                }}
              >
                {Object.entries(filters).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <button type="submit" className={buttonClass} disabled={busy}>
          Consultar turnos
        </button>
      </form>
      {notice && <p role="status">{notice}</p>}
      {result && <p role="status">{result.total === 1 ? "1 turno encontrado." : `${result.total} turnos encontrados.`}</p>}
      {result && (
        <ul className={local.rows}>
          {result.entries.map(entry => (
            <li key={entry.code} className={local.row}>
              <p>
                <strong>{clockLabel(entry.markings)}</strong> · Código {entry.code} · {entry.source === "PAYROLL" ? "Folha" : "Escalas"}
                {entry.archived && " · Arquivado"}
              </p>
              <p className={textStyles.muted}>Tempo trabalhado: {durationLabel(entry.markings)}</p>
              {pending?.code !== entry.code ? (
                <div className={layoutStyles.actions}>
                  <button type="button" className={buttonClass} disabled={busy} onClick={() => setPending({ code: entry.code, action: "edit" })}>
                    Editar
                  </button>
                  {entry.source === "CATALOG" && (
                    <button type="button" className={buttonClass} disabled={busy} onClick={() => setPending({ code: entry.code, action: "archive" })}>
                      {entry.archived ? "Restaurar" : "Arquivar"}
                    </button>
                  )}
                  <button type="button" className={buttonClass} disabled={busy} onClick={() => setPending({ code: entry.code, action: "delete" })}>
                    Excluir
                  </button>
                </div>
              ) : pending.action === "edit" ? (
                <CatalogEntryEditor
                  entry={entry}
                  task={task}
                  onCancel={() => setPending(null)}
                  onSaved={value =>
                    finish(`Código ${value.code} salvo com o horário ${value.markings.join(" ")}. Escalas já salvas não mudaram.`, rows =>
                      rows.map(row => (row.code === entry.code ? value : row)),
                    )
                  }
                />
              ) : (
                <div className={layoutStyles.stackSmall}>
                  <p>
                    {pending.action === "delete"
                      ? `Excluir o código ${entry.code}? Só é excluído se nenhuma escala salva nem a base usarem o código ou o horário. Não há como desfazer.`
                      : entry.archived
                        ? "Restaurar este horário com o mesmo código?"
                        : "Arquivar? Ele deixa de ser oferecido em todas as empresas; escalas e código são preservados."}
                  </p>
                  <div className={layoutStyles.actions}>
                    <button
                      type="button"
                      className={buttonClass}
                      disabled={busy}
                      onClick={() => void (pending.action === "delete" ? remove(entry) : changeArchived(entry))}
                    >
                      {pending.action === "delete" ? "Confirmar exclusão" : entry.archived ? "Confirmar restauração" : "Confirmar arquivamento"}
                    </button>
                    <button type="button" className={buttonClass} disabled={busy} onClick={() => setPending(null)}>
                      Cancelar
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {result?.nextCursor && (
        <button type="button" disabled={busy} className={buttonClass} onClick={() => void consult(result.nextCursor ?? undefined)}>
          Próxima página
        </button>
      )}
    </details>
  );
}
