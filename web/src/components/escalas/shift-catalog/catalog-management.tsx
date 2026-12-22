"use client";

import { useEffect, useState } from "react";
import type { TurnoCatalogEntryDto, TurnoCatalogPageDto, TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import { fitsTurnoWorkBlockLimit, minutesClock, readTurnoClockMarks, TURNO_WORK_BLOCK_LIMIT_CLOCK, turnoClockMealIssue, turnoClockWorkMinutes } from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "../controls";
import styles from "../escalas.module.css";
import { CatalogEntryEditor } from "./catalog-entry-editor";
import { CatalogMaintenancePanel, readCatalogPreparationSeal } from "./catalog-maintenance-panel";
import { PayrollReferencePanel } from "./payroll-reference-panel";
import local from "./flow.module.css";
import { catalogPost, catalogRequest } from "./client";
import { useCatalogTask } from "./use-catalog-task";

const emptyMarks = ["", "", "", ""] as const;
const labels = ["Entrada", "Saída para o intervalo", "Retorno do intervalo", "Saída final"] as const;

function durationLabel(marks: TurnoClockMarks) {
  const [before, after] = turnoClockWorkMinutes(marks);
  return after ? `${minutesClock(before)} + ${minutesClock(after)} = ${minutesClock(before + after)}` : minutesClock(before);
}

export function CatalogManagement({ disabled, onChange }: { disabled: boolean; onChange: () => void }) {
  const task = useCatalogTask();
  const [name, setName] = useState("");
  const [marks, setMarks] = useState<TurnoClockMarks>(emptyMarks);
  const [search, setSearch] = useState("");
  const [result, setResult] = useState<TurnoCatalogPageDto | null>(null);
  const [pending, setPending] = useState<TurnoCatalogEntryDto | null>(null);
  const [notice, setNotice] = useState("");
  const [sealed, setSealed] = useState(false);
  const [maintenanceVersion, setMaintenanceVersion] = useState(0);
  const [checkingSeal, setCheckingSeal] = useState(false);
  const reportError = task.reportError;
  useEffect(() => {
    let active: AbortController | undefined;
    function refreshSeal() {
      active?.abort();
      const request = new AbortController();
      active = request;
      setMaintenanceVersion(version => version + 1);
      setCheckingSeal(true);
      void readCatalogPreparationSeal(request.signal).then(current => {
        if (!request.signal.aborted && current) setSealed(true);
      }).catch(() => {
        if (!request.signal.aborted) reportError("Não foi possível conferir a situação dos códigos. Consulte novamente no painel de preparação.");
      }).finally(() => {
        if (!request.signal.aborted) setCheckingSeal(false);
      });
    }
    window.addEventListener("escalas:catalog-sealed", refreshSeal);
    return () => {
      active?.abort();
      window.removeEventListener("escalas:catalog-sealed", refreshSeal);
    };
  }, [reportError]);
  const [entered, left, returned, ended] = marks;
  const simple = !returned && !ended;
  const markings = readTurnoClockMarks([entered, left, simple ? "00:00" : returned, simple ? "00:00" : ended].join(" "));
  const overLimit = Boolean(markings && !fitsTurnoWorkBlockLimit(markings));
  const shortMeal = markings && turnoClockMealIssue(markings);
  const busy = disabled || Boolean(task.busy);

  async function consult(cursor?: string) {
    const query = new URLSearchParams({ search: search.trim() });
    if (cursor) query.set("cursor", cursor);
    setPending(null);
    setNotice("");
    await task.run("Consultando horários…", signal => catalogRequest<TurnoCatalogPageDto & { sealedAt?: string | null }>(`/api/escalas/turnos?${query}`, { signal }),
      value => {
        if (typeof value.sealedAt === "string") setSealed(true);
        setResult(value);
      }, { focusOnError: true });
  }

  async function create() {
    if (!markings || overLimit || shortMeal || busy) return;
    await task.run("Salvando horário…", signal => catalogPost<TurnoCatalogEntryDto>("/api/escalas/turnos", {
      action: "CREATE_CATALOG", markings,
    }, signal), entry => {
      setNotice(`Horário ${entry.name} cadastrado. Código automático: ${entry.code}.`);
      setName("");
      setMarks(emptyMarks);
      setResult(null);
      setPending(null);
      onChange();
    }, { focusOnError: true });
  }

  async function changeArchived(entry: TurnoCatalogEntryDto) {
    await task.run("Atualizando horário…", signal => catalogPost<TurnoCatalogEntryDto>("/api/escalas/turnos", {
      action: "SET_CATALOG_ARCHIVED", code: entry.code, archived: !entry.archived, confirm: true,
    }, signal), changed => {
      setResult(previous => previous && { ...previous, entries: previous.entries.map(row => row.code === changed.code ? changed : row) });
      setPending(null);
      setNotice(changed.archived ? "Horário retirado das novas escolhas. O histórico foi preservado." : "Horário disponível novamente com o mesmo código.");
      onChange();
    }, { focusOnError: true });
  }

  return <>
    {task.error && <div ref={task.errorRef} role="alert" tabIndex={-1} className={styles.errorText}>{task.error}</div>}
    <details className={panelClass}>
    <summary className={styles.disclosureTrigger}>Cadastrar ou arquivar horários do catálogo global</summary>
    <p className={styles.muted}>Cada horário é cadastrado uma só vez no sistema. O código é automático e compartilhado por todas as empresas.</p>
    <form className={styles.stackSmall} onSubmit={event => { event.preventDefault(); void create(); }}>
      <fieldset className={styles.stackSmall} disabled={busy}>
        <legend className={styles.sectionTitle}>Novo horário</legend>
        <Field label="Preencher pelo nome do horário" hint="Opcional. Digite ou cole, por exemplo: 08:00 12:00 14:00 18:24.">{id => <input
          id={id} className={controlClass} value={name} maxLength={48} onChange={event => {
            const value = event.target.value;
            setName(value);
            const match = readTurnoClockMarks(value);
            if (match) setMarks(match[2] === "00:00" && match[3] === "00:00" ? [match[0], match[1], "", ""] : match);
          }} />}</Field>
        <div className={styles.formGrid}>
          {labels.map((label, index) => <Field key={label} label={index === 1 && simple ? "Saída ou início do intervalo" : label}>{id => <input
            id={id} className={controlClass} type="time" value={marks[index]} onChange={event => {
              const next = [...marks] as [string, string, string, string];
              next[index] = event.target.value;
              setMarks(next);
            }} />}</Field>)}
        </div>
        <p className={styles.muted}>{simple ? "Sem intervalo? Preencha somente Entrada e Saída." : entered && left && returned && ended
          ? markings ? `Intervalo não remunerado: ${left} a ${returned}.` : "Confira a ordem da entrada, saída, retorno e saída final."
          : "Preencha as quatro marcações para um horário com intervalo."}</p>
        {markings && <p role="status">Tempo trabalhado: <strong>{durationLabel(markings)}</strong>. Limite: {TURNO_WORK_BLOCK_LIMIT_CLOCK} por período.</p>}
        {overLimit && <p role="alert" className={styles.errorText}>Reduza o período que passa de {TURNO_WORK_BLOCK_LIMIT_CLOCK}.</p>}
        {shortMeal && <p role="alert" className={styles.errorText}>{shortMeal}</p>}
        <button type="submit" className={primaryClass} disabled={!markings || overLimit || Boolean(shortMeal)}>Cadastrar horário</button>
      </fieldset>
    </form>
    <form className={styles.stackSmall} onSubmit={event => { event.preventDefault(); void consult(); }}>
      <Field label="Buscar horários cadastrados" hint="Busque pelo horário ou código. Sem busca, mostra todos.">{id => <input
        id={id} className={controlClass} value={search} maxLength={48} disabled={busy} onChange={event => {
          setSearch(event.target.value);
          setResult(null);
          setPending(null);
        }} />}</Field>
      <button type="submit" className={buttonClass} disabled={busy}>Consultar horários</button>
    </form>
    {result && <ul className={local.rows}>
      {result.entries.map(entry => <li key={entry.code} className={local.row}>
        <p><strong>{entry.markings[2] === "00:00" && entry.markings[3] === "00:00"
          ? `${entry.markings[0]}–${entry.markings[1]}`
          : `${entry.markings[0]}–${entry.markings[1]} / ${entry.markings[2]}–${entry.markings[3]}`}</strong> · Código {entry.code}{entry.archived && " · Arquivado"}</p>
        <p className={styles.muted}>Tempo trabalhado: {durationLabel(entry.markings)}</p>
        {pending?.code === entry.code ? <div className={styles.stackSmall}>
          <p>{entry.archived ? "Restaurar este horário no catálogo global com o mesmo código?" : "Arquivar no catálogo global? O turno deixará de ser oferecido em todas as empresas, mas as escalas e o código serão preservados."}</p>
          <div className={styles.actions}>
            <button type="button" className={buttonClass} disabled={busy} onClick={() => void changeArchived(entry)}>{entry.archived ? "Confirmar restauração" : "Confirmar arquivamento"}</button>
            <button type="button" className={buttonClass} disabled={busy} onClick={() => setPending(null)}>Cancelar</button>
          </div>
        </div> : <button type="button" className={buttonClass} disabled={busy} onClick={() => setPending(entry)}>{entry.archived ? "Restaurar horário" : "Arquivar horário"}</button>}
      </li>)}
    </ul>}
    {result && !result.entries.length && <p>Nenhum horário encontrado.</p>}
    {result?.nextCursor && <button type="button" disabled={busy} className={buttonClass} onClick={() => void consult(result.nextCursor ?? undefined)}>Próxima página de horários</button>}
    {notice && <p role="status">{notice}</p>}
    </details>
    <CatalogEntryEditor disabled={disabled} task={task} onChange={() => {
      setResult(null);
      setPending(null);
      onChange();
    }} />
    <CatalogMaintenancePanel key={maintenanceVersion} disabled={disabled || checkingSeal} sealed={sealed} task={task} onSeal={() => setSealed(true)} onChange={() => {
      setResult(null);
      setPending(null);
      onChange();
    }} />
    <PayrollReferencePanel disabled={disabled} task={task} onChanged={onChange} />
    {task.busy && <p role="status">{task.busy}</p>}
  </>;
}
