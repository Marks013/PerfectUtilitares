"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { OPERATIONAL_REPORT_SECTION_LABELS, reportDateRequired, type OperationalReportSection } from "@/lib/escalas/operational-report-contracts";
import { PERIOD_REPORT_PATH } from "@/lib/escalas/period-report-contract";
import type { EscalaExportMode } from "@/lib/escalas/presentation";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { canDisplayEscalaAction, canReadEscalaCoverage, useEscalaClientAccess } from "./access-context";
import { buttonClass, Check, controlClass, Field, panelClass, primaryClass } from "./controls";
import { parseSavedWorkspace } from "./draft-persistence";
import { periodReportCandidates, periodReportPlanLabel, periodReportPreview } from "./period-report-model";
import type { WorkspaceSummary } from "./use-escalas-workspace";
import { displayDate, responseMessage } from "./workspace-model";
import { EscalaRequestError, responseCode } from "./workspace-feedback-model";
import styles from "./escalas.module.css";

type Format = "pdf" | "xlsx";
type Props = {
  workspace: EscalaWorkspace;
  plans: readonly WorkspaceSummary[];
  disabled: boolean;
  kind: "schedule" | "operational";
  onExportStateChange?: (request: symbol, active: boolean) => void;
};
type PairResult = { key: string; current: EscalaWorkspace; other: EscalaWorkspace } | { key: string; error: string };
type Feedback = { key: string; state: "loading" | "done" | "error" | "stale"; message: string };
const contentTypes: Record<Format, string> = {
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

async function requireSuccess(response: Response) {
  if (response.ok) return;
  if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
  const body: unknown = await response.json().catch(() => null);
  throw new EscalaRequestError(responseCode(body), response.status, body ? responseMessage(body) : "Não foi possível preparar o relatório. Tente novamente.");
}

function toggle<T>(items: T[], item: T, checked: boolean): T[] {
  return checked ? [...items, item] : items.filter(value => value !== item);
}

async function loadPlanning(id: string, signal: AbortSignal) {
  const response = await fetch("/api/escalas?id=" + encodeURIComponent(id), { cache: "no-store", signal });
  signal.throwIfAborted();
  await requireSuccess(response);
  const body: unknown = await response.json().catch(() => null);
  signal.throwIfAborted();
  let loaded: EscalaWorkspace;
  try { loaded = parseSavedWorkspace(body); }
  catch { throw new Error("O servidor não retornou um planejamento salvo válido."); }
  if (loaded.id !== id) throw new Error("O servidor retornou outro planejamento.");
  return loaded;
}

export function PeriodReport({ workspace, plans, kind, disabled, onExportStateChange }: Props) {
  const access = useEscalaClientAccess();
  const branch = workspace.input.branchCode;
  const operational = kind === "operational";
  const pdf = operational ? canReadEscalaCoverage(access, branch) : canDisplayEscalaAction(access, "export.schedule.pdf", branch);
  const xlsx = !operational && canDisplayEscalaAction(access, "export.schedule.xlsx", branch);
  const candidates = useMemo(() => periodReportCandidates(workspace, plans), [workspace, plans]);
  const [selection, setSelection] = useState({ id: "", attempt: 0 });
  const [result, setResult] = useState<PairResult | null>(null);
  const [mode, setMode] = useState<EscalaExportMode>("both");
  const [encOnly, setEncOnly] = useState(false);
  const [sections, setSections] = useState<OperationalReportSection[]>(["summary", "calendar", "journeys"]);
  const [sectorFilter, setSectorFilter] = useState<string[]>([]);
  const [date, setDate] = useState("");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const requested = candidates.find(({ plan }) => plan.id === selection.id)?.plan;
  const requestedId = requested?.id;
  const pairKey = requested ? JSON.stringify([requested.id, requested.revision, selection.attempt]) : "";
  const pair = result?.key === pairKey && "other" in result ? result : null;
  const pairError = result?.key === pairKey && "error" in result ? result.error : undefined;
  const pairLoading = Boolean(requested && result?.key !== pairKey && !disabled);

  useEffect(() => {
    if (!requestedId || disabled || (!pdf && !xlsx)) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    void Promise.all([loadPlanning(workspace.id, signal), loadPlanning(requestedId, signal)]).then(([current, other]) => {
      signal.throwIfAborted();
      if (current.input.branchCode !== branch) throw new Error("A filial do planejamento aberto mudou. Reabra o planejamento.");
      setResult({ key: pairKey, current, other });
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setResult({ key: pairKey, error: signal.aborted
        ? "O planejamento demorou para responder. Atualize a seleção."
        : cause instanceof Error ? cause.message : "Não foi possível conferir os planejamentos." });
    });
    return () => controller.abort();
  }, [requestedId, pairKey, workspace.id, branch, disabled, pdf, xlsx]);

  const preview = useMemo(() => pair && periodReportPreview(pair.current, pair.other, encOnly), [pair, encOnly]);
  const selectedSections = sections.filter(section => preview?.sections.includes(section));
  const sectors = sectorFilter.filter(sector => preview?.sectors.includes(sector));
  const dates = preview?.timedDates ?? [];
  const requiresDate = reportDateRequired(selectedSections) || Boolean(selectedSections.includes("coverage") && !preview?.bothHaveRoster);
  const acceptsDate = requiresDate || selectedSections.includes("coverage");
  const selectedDate = acceptsDate ? dates.includes(date) ? date : requiresDate ? dates[0] ?? "" : "" : "";
  const selectedMode = preview?.referencesOnly ? "hours" : mode;
  const gap = preview?.sources.find(source => source.missing.length > 0);
  const needsSync = preview?.sources.some(({ source }) => source.status === "DRAFT" && source.workforce?.needsSync);
  const noEnc = encOnly && preview?.sectors.length === 0;
  const staleFilter = Boolean(preview && sectorFilter.length > 0 && sectors.length === 0);
  const wholePeriod = !operational || selectedSections.some(section => section === "calendar" || section === "summary"
    || section === "coverage" && !selectedDate);
  const blocked = disabled || !preview || Boolean(needsSync || noEnc || staleFilter || gap && wholePeriod)
    || (operational && (!selectedSections.length || requiresDate && !selectedDate));
  const requestKey = JSON.stringify([workspace.id, workspace.revision, pairKey, pair?.current.revision, pair?.other.revision, blocked, pdf, xlsx,
    selectedMode, encOnly, selectedSections, sectors, selectedDate]);
  const activeContext = useRef(requestKey);
  activeContext.current = requestKey;
  const activeRequest = useRef<{ controller: AbortController; key: string } | null>(null);
  useEffect(() => () => {
    if (activeRequest.current?.key === requestKey) {
      activeRequest.current.controller.abort();
      activeRequest.current = null;
    }
  }, [requestKey]);
  const status = feedback?.key === requestKey ? feedback : null;

  async function download(format: Format) {
    if (blocked || !pair || !preview || activeRequest.current || status?.state === "stale"
      || (format === "pdf" ? !pdf : !xlsx || encOnly)) return;
    const params = new URLSearchParams({ id: pair.current.id, revision: String(pair.current.revision),
      otherId: pair.other.id, otherRevision: String(pair.other.revision), kind, format });
    if (!operational) params.set("mode", selectedMode);
    if (encOnly) params.set("encOnly", "true");
    for (const sector of sectors) params.append("sector", sector);
    if (operational) for (const section of selectedSections) params.append("section", section);
    if (operational && selectedDate) params.set("date", selectedDate);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
    activeRequest.current = { controller, key: requestKey };
    const exportId = Symbol();
    onExportStateChange?.(exportId, true);
    const valid = () => activeRequest.current?.controller === controller && !controller.signal.aborted && activeContext.current === requestKey;
    setFeedback({ key: requestKey, state: "loading", message: "Preparando o arquivo do período." });
    try {
      const response = await fetch(`${PERIOD_REPORT_PATH}?${params}`, { cache: "no-store", signal });
      if (!valid()) return;
      signal.throwIfAborted();
      await requireSuccess(response);
      if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== contentTypes[format]) {
        throw new Error("O servidor retornou um formato de arquivo inesperado.");
      }
      const blob = await response.blob();
      if (!valid()) return;
      signal.throwIfAborted();
      if (!blob.size) throw new Error("O arquivo retornado está vazio.");
      const filename = /filename="([a-zA-Z0-9_.-]+)"/i.exec(response.headers.get("content-disposition") ?? "")?.[1];
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename ?? `escala-${branch.replace(/[^a-zA-Z0-9_-]/g, "_")}-${preview.startDate}-${preview.endDate}.${format}`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setFeedback({ key: requestKey, state: "done", message: `${format.toUpperCase()} preparado para download.` });
    } catch (cause) {
      if (!valid()) return;
      const stale = cause instanceof EscalaRequestError && cause.code === "ESCALA_PERIOD_STALE_REVISION";
      setFeedback({ key: requestKey, state: stale ? "stale" : "error", message: signal.aborted
        ? "O arquivo demorou para ser preparado. Tente novamente."
        : cause instanceof Error ? cause.message : "Não foi possível gerar o relatório." });
    } finally {
      if (activeRequest.current?.controller === controller) activeRequest.current = null;
      onExportStateChange?.(exportId, false);
    }
  }

  function selectOther(id: string) {
    setSelection(previous => ({ id, attempt: previous.attempt + 1 }));
    setSectorFilter([]);
    setDate("");
    setFeedback(null);
  }

  if (!pdf && !xlsx) return null;
  const loading = status?.state === "loading";
  const retry = () => setSelection(previous => ({ ...previous, attempt: previous.attempt + 1 }));
  return <details className={panelClass}>
    <summary className={styles.disclosureTrigger}>{operational ? "Relatório operacional de 21 a 20" : "Relatório de 21 a 20"}</summary>
    <div className={`${styles.disclosureBody} ${styles.stackSmall}`}>
      <p className={styles.muted}>Filial {branch} · planejamento aberto na revisão {workspace.revision}.</p>
      <p className={styles.muted}>Cada setor começa em uma página própria do mesmo PDF.</p>
      {disabled && <p role="status" className={styles.muted}>Conclua a operação atual e salve o planejamento para emitir o relatório.</p>}
      <Field label="Outro planejamento da filial" hint={candidates.length ? undefined : "É necessário um planejamento salvo do mês anterior ou seguinte nesta filial."}
        error={pairError}>
        {id => <select id={id} className={controlClass} value={requested?.id ?? ""} disabled={disabled || !candidates.length}
          onChange={event => selectOther(event.target.value)}>
          <option value="">Selecione o outro planejamento</option>
          {candidates.map(({ plan }) => <option key={plan.id} value={plan.id}>{periodReportPlanLabel(plan)}</option>)}
        </select>}
      </Field>
      {pairLoading && <p role="status" className={styles.muted}>Conferindo as revisões salvas dos dois planejamentos.</p>}
      {pairError && <button type="button" className={buttonClass} disabled={disabled} onClick={retry}>Atualizar planejamentos</button>}
      {pair && !preview && <p role="alert" className={styles.errorText}>O planejamento carregado não pertence ao mês adjacente desta filial. Atualize a seleção.</p>}
      {preview && <>
        <p><strong>{displayDate(preview.startDate)} a {displayDate(preview.endDate)}</strong></p>
        <ul className={styles.stackSmall}>
          {preview.sources.map(({ source }) => <li key={source.id}>{periodReportPlanLabel(source)}</li>)}
        </ul>
        {gap && <p role={wholePeriod ? "alert" : "status"} className={wholePeriod ? styles.errorText : styles.muted}>
          {periodReportPlanLabel(gap.source)} sem dados operacionais em {gap.missing.map(displayDate).join(", ")}.
        </p>}
        {needsSync && <p role="alert" className={styles.errorText}>Atualize a equipe do planejamento em rascunho antes de gerar o relatório.</p>}
        <fieldset disabled={disabled || needsSync} className={styles.stackSmall}>
          {pdf && <Field label="Colaboradores" hint={encOnly ? "Somente ENC é emitido em PDF. A cobertura por horário exige turnos com jornada." : undefined}>
            {id => <select id={id} className={controlClass} value={encOnly ? "enc" : "all"}
              onChange={event => { setEncOnly(event.target.value === "enc"); setDate(""); setFeedback(null); }}>
              <option value="all">Todos os colaboradores</option>
              <option value="enc">Somente ENC (não subordinado a horário)</option>
            </select>}
          </Field>}
          {operational ? <>
            <fieldset className={styles.stackSmall}><legend>Seções do PDF do período</legend>
              {preview.sections.map(section => <Check key={section} label={OPERATIONAL_REPORT_SECTION_LABELS[section]}
                checked={selectedSections.includes(section)} onChange={checked => { setSections(previous => toggle(previous, section, checked)); setFeedback(null); }} />)}
            </fieldset>
            {acceptsDate && <Field label={requiresDate ? "Dia do relatório" : "Dia da cobertura (opcional)"}
              hint={!preview.bothHaveRoster ? "A seleção mostra somente os dias do planejamento com grade disponível." : undefined}>
              {id => <select id={id} className={controlClass} value={selectedDate} onChange={event => { setDate(event.target.value); setFeedback(null); }}>
                {!requiresDate && <option value="">Período inteiro</option>}
                {dates.map(day => <option key={day} value={day}>{displayDate(day)}</option>)}
              </select>}
            </Field>}
          </> : <Field label="Conteúdo do relatório do período" hint={preview.referencesOnly ? "Um dos planejamentos tem apenas referências de horários." : undefined}>
            {id => <select id={id} className={controlClass} value={selectedMode} disabled={preview.referencesOnly}
              onChange={event => { setMode(event.target.value as EscalaExportMode); setFeedback(null); }}>
              {!preview.referencesOnly && <option value="both">Folgas e horários</option>}
              {!preview.referencesOnly && <option value="rest">Somente folgas</option>}
              <option value="hours">{preview.referencesOnly ? "Horários e referências" : "Somente horários"}</option>
            </select>}
          </Field>}
          {preview.sectors.length > 0 && <details className={styles.disclosure}>
            <summary className={styles.disclosureTrigger}>Filtrar setores{sectors.length > 0 ? ` (${sectors.length})` : ""}</summary>
            <fieldset className={`${styles.disclosureBody} ${styles.stackSmall}`}>
              <legend className="sr-only">Setores do relatório do período</legend>
              <p className={styles.muted}>Sem seleção, inclui todos os setores disponíveis.</p>
              {preview.sectors.map(sector => <Check key={sector} label={sector} checked={sectors.includes(sector)}
                onChange={checked => { setSectorFilter(previous => toggle(previous.filter(value => preview.sectors.includes(value)), sector, checked)); setFeedback(null); }} />)}
              {staleFilter && <button type="button" className={buttonClass} onClick={() => { setSectorFilter([]); setFeedback(null); }}>Limpar filtro de setores</button>}
            </fieldset>
          </details>}
          {encOnly && (noEnc || staleFilter) && <p role="status" className={styles.muted}>Nenhum colaborador ENC nos setores selecionados.</p>}
          <div className={styles.actions}>
            {pdf && <button type="button" className={primaryClass} disabled={blocked || loading || status?.state === "stale"} onClick={() => void download("pdf")}>Gerar PDF de 21 a 20</button>}
            {xlsx && !encOnly && <button type="button" className={buttonClass} disabled={blocked || loading || status?.state === "stale"} onClick={() => void download("xlsx")}>Gerar XLSX de 21 a 20</button>}
          </div>
        </fieldset>
        {status && <p role={status.state === "error" || status.state === "stale" ? "alert" : "status"}
          className={status.state === "error" || status.state === "stale" ? styles.errorText : styles.muted}>{status.message}</p>}
        {status?.state === "stale" && <button type="button" className={buttonClass} disabled={disabled} onClick={retry}>Atualizar planejamentos</button>}
      </>}
    </div>
  </details>;
}
