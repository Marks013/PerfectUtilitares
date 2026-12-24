"use client";

import { useQuery } from "@tanstack/react-query";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { useEffect, useMemo, useRef, useState } from "react";
import { OPERATIONAL_REPORT_SECTION_LABELS, reportDateRequired, type OperationalReportSection } from "@/lib/escalas/reports/operational-report-contracts";
import { isPeriodReportDaySection, PERIOD_REPORT_PATH } from "@/lib/escalas/reports/period-report-contract";
import type { EscalaExportMode } from "@/lib/escalas/presentation";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { downloadBlob } from "../../download-blob";
import { canDisplayEscalaAction, canReadEscalaCoverage, useEscalaClientAccess } from "../access-context";
import { buttonClass, Check, controlClass, Field, panelClass, primaryClass } from "../controls";
import { parseSavedWorkspace } from "../plan/draft-persistence";
import { periodReportCandidates, periodReportDaySectors, periodReportPlanLabel, periodReportPreview } from "./period-report-model";
import type { WorkspaceSummary } from "../workspace/use-escalas-workspace";
import { displayDate, responseMessage } from "../workspace/workspace-model";
import { EscalaRequestError, responseCode } from "../workspace/workspace-feedback-model";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

type Format = "pdf" | "xlsx";
type Kind = "schedule" | "operational";
type Props = {
  workspace: EscalaWorkspace;
  plans: readonly WorkspaceSummary[];
  disabled: boolean;
  onExportStateChange?: (request: symbol, active: boolean) => void;
};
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
  const response = await fetch(`/api/escalas?id=${encodeURIComponent(id)}`, { cache: "no-store", signal });
  signal.throwIfAborted();
  await requireSuccess(response);
  const body: unknown = await response.json().catch(() => null);
  signal.throwIfAborted();
  let loaded: EscalaWorkspace;
  try {
    loaded = parseSavedWorkspace(body);
  } catch {
    throw new Error("O servidor não retornou um planejamento salvo válido.");
  }
  if (loaded.id !== id) throw new Error("O servidor retornou outro planejamento.");
  return loaded;
}

export function PeriodReport({ workspace, plans, disabled, onExportStateChange }: Props) {
  const access = useEscalaClientAccess();
  const branch = workspace.input.branchCode;
  const schedulePdf = canDisplayEscalaAction(access, "export.schedule.pdf", branch);
  const scheduleXlsx = canDisplayEscalaAction(access, "export.schedule.xlsx", branch);
  const canSchedule = schedulePdf || scheduleXlsx;
  const canOperational = canReadEscalaCoverage(access, branch);
  const canReport = canSchedule || canOperational;
  const [chosenKind, setChosenKind] = useState<Kind>("schedule");
  const kind: Kind = canOperational && (chosenKind === "operational" || !canSchedule) ? "operational" : "schedule";
  const operational = kind === "operational";
  const pdf = operational ? canOperational : schedulePdf;
  const xlsx = !operational && scheduleXlsx;
  const candidates = useMemo(() => periodReportCandidates(workspace, plans), [workspace, plans]);
  const [selection, setSelection] = useState({ id: "", attempt: 0 });
  const [mode, setMode] = useState<EscalaExportMode>("both");
  const [onlyEnc, setOnlyEnc] = useState(false);
  const encOnly = pdf && onlyEnc;
  const [sections, setSections] = useState<OperationalReportSection[]>(["summary", "calendar", "journeys"]);
  const [sectorFilter, setSectorFilter] = useState<string[]>([]);
  const [date, setDate] = useState("");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const requested = candidates.find(({ plan }) => plan.id === selection.id)?.plan;
  const requestedId = requested?.id;
  const requestedRevision = requested?.revision;
  const pairKey = requested ? JSON.stringify([workspace.id, workspace.revision, requested.id, requested.revision, selection.attempt]) : "";
  // A chave reúne filial, revisões e tentativa: a resposta de uma seleção anterior nunca aparece na atual.
  const planningPair = useQuery({
    queryKey: ["escalas", "period-report-pair", branch, pairKey],
    enabled: Boolean(requested) && !disabled && canReport,
    queryFn: async ({ signal: released }) => {
      if (!requestedId || requestedRevision === undefined) throw new Error("Selecione o outro planejamento.");
      const signal = AbortSignal.any([released, AbortSignal.timeout(15_000)]);
      try {
        const [current, other] = await Promise.all([loadPlanning(workspace.id, signal), loadPlanning(requestedId, signal)]);
        signal.throwIfAborted();
        if (current.input.branchCode !== branch) throw new Error("A filial do planejamento aberto mudou. Reabra o planejamento.");
        if (current.revision < workspace.revision || other.revision < requestedRevision) {
          throw new Error("O servidor retornou uma revisão anterior à exibida. Atualize os planejamentos.");
        }
        if (!periodReportCandidates(current, [other]).length) {
          throw new Error("O planejamento retornado não corresponde a um mês vizinho desta filial. Atualize os planejamentos.");
        }
        return { current, other };
      } catch (cause) {
        if (signal.aborted && !released.aborted) throw new Error("O planejamento demorou para responder. Atualize a seleção.");
        throw cause;
      }
    },
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const pair = requested && !planningPair.isError ? (planningPair.data ?? null) : null;
  const pairError = requested && planningPair.error ? clientErrorMessage(planningPair.error, "Não foi possível conferir os planejamentos.") : undefined;
  const pairLoading = Boolean(requested && !pair && !pairError && !disabled);

  const preview = useMemo(() => pair && periodReportPreview(pair.current, pair.other, encOnly), [pair, encOnly]);
  const selectedSections = sections.filter(section => preview?.sections.includes(section));
  const dates = preview?.timedDates ?? [];
  const requiresDate = reportDateRequired(selectedSections) || Boolean(selectedSections.includes("coverage") && !preview?.bothHaveRoster);
  const acceptsDate = requiresDate || selectedSections.includes("coverage");
  const selectedDate = acceptsDate ? (dates.includes(date) ? date : requiresDate ? (dates[0] ?? "") : "") : "";
  const dailyOnly = operational && Boolean(selectedDate) && selectedSections.length > 0 && selectedSections.every(isPeriodReportDaySection);
  const availableSectors = useMemo(
    () => (preview ? (dailyOnly ? periodReportDaySectors(preview, selectedDate) : preview.sectors) : []),
    [preview, dailyOnly, selectedDate],
  );
  const sectors = sectorFilter.filter(sector => availableSectors.includes(sector));
  const unavailableSectors = sectorFilter.filter(sector => !availableSectors.includes(sector));
  const selectedMode = preview?.referencesOnly ? "hours" : mode;
  const gap = preview?.sources.find(source => source.missing.length > 0);
  const needsSync = preview?.sources.some(({ source }) => source.status === "DRAFT" && source.workforce?.needsSync);
  const noEnc = encOnly && preview?.sectors.length === 0;
  const noDailySectors = dailyOnly && !availableSectors.length;
  const staleFilter = Boolean(preview && unavailableSectors.length);
  const wholePeriod =
    !operational || selectedSections.some(section => section === "calendar" || section === "summary" || (section === "coverage" && !selectedDate));
  const sectionNotice = !operational
    ? null
    : !selectedSections.length
      ? "Selecione pelo menos uma seção para gerar o PDF."
      : requiresDate && !selectedDate
        ? "Escolha um dia com grade disponível ou retire as seções diárias."
        : null;
  const blocked = disabled || !preview || Boolean(needsSync || noEnc || noDailySectors || staleFilter || (gap && wholePeriod)) || Boolean(sectionNotice);
  const requestKey = JSON.stringify([
    workspace.id,
    workspace.revision,
    pairKey,
    pair?.current.revision,
    pair?.other.revision,
    blocked,
    kind,
    pdf,
    xlsx,
    selectedMode,
    encOnly,
    selectedSections,
    sectors,
    selectedDate,
  ]);
  const activeContext = useRef(requestKey);
  activeContext.current = requestKey;
  const activeRequest = useRef<{ controller: AbortController; key: string } | null>(null);
  useEffect(
    () => () => {
      if (activeRequest.current?.key === requestKey) {
        activeRequest.current.controller.abort();
        activeRequest.current = null;
      }
    },
    [requestKey],
  );
  const status = feedback?.key === requestKey && (feedback.state !== "loading" || activeRequest.current?.key === requestKey) ? feedback : null;

  async function download(format: Format) {
    if (blocked || !pair || !preview || activeRequest.current || status?.state === "stale" || (format === "pdf" ? !pdf : !xlsx || encOnly)) return;
    const params = new URLSearchParams({
      id: pair.current.id,
      revision: String(pair.current.revision),
      otherId: pair.other.id,
      otherRevision: String(pair.other.revision),
      kind,
      format,
    });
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
      downloadBlob(blob, filename ?? `escala-${branch.replace(/[^a-zA-Z0-9_-]/g, "_")}-${preview.startDate}-${preview.endDate}.${format}`, 60_000);
      setFeedback({ key: requestKey, state: "done", message: `${format.toUpperCase()} preparado para download.` });
    } catch (cause) {
      if (!valid()) return;
      const stale = cause instanceof EscalaRequestError && cause.code === "ESCALA_PERIOD_STALE_REVISION";
      setFeedback({
        key: requestKey,
        state: stale ? "stale" : "error",
        message: signal.aborted ? "O arquivo demorou para ser preparado. Tente novamente." : clientErrorMessage(cause, "Não foi possível gerar o relatório."),
      });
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

  if (!canReport) return null;
  const loading = status?.state === "loading";
  const retry = () => setSelection(previous => ({ ...previous, attempt: previous.attempt + 1 }));
  return (
    <details className={panelClass}>
      <summary className={disclosureStyles.disclosureTrigger}>Relatório de 21 a 20</summary>
      <div className={`${disclosureStyles.disclosureBody} ${layoutStyles.stackSmall}`}>
        <p className={textStyles.muted}>
          Filial {branch} · planejamento aberto na revisão {workspace.revision}.
        </p>
        {disabled && (
          <p role="status" className={textStyles.muted}>
            Conclua a operação atual e salve o planejamento para emitir o relatório.
          </p>
        )}
        {canSchedule && canOperational && (
          <Field label="Tipo de relatório">
            {id => (
              <select
                id={id}
                className={controlClass}
                value={kind}
                disabled={disabled}
                onChange={event => {
                  if (event.target.value !== "schedule" && event.target.value !== "operational") return;
                  setChosenKind(event.target.value);
                  setFeedback(null);
                }}
              >
                <option value="schedule">Escala — folgas e horários</option>
                <option value="operational">Operacional — seções e cobertura</option>
              </select>
            )}
          </Field>
        )}
        <p className={textStyles.muted}>
          {operational
            ? "Operacional: escolha as seções do PDF, como resumo, calendário e cobertura."
            : "Escala: consulte folgas e horários nos formatos liberados para seu acesso."}
          {pdf && " No PDF, cada setor começa em uma página própria."}
        </p>
        <Field
          label="Outro planejamento da filial"
          hint={candidates.length ? undefined : "É necessário um planejamento salvo do mês anterior ou seguinte nesta filial."}
          error={pairError}
        >
          {id => (
            <select
              id={id}
              className={controlClass}
              value={requested?.id ?? ""}
              disabled={disabled || !candidates.length}
              onChange={event => selectOther(event.target.value)}
            >
              <option value="">Selecione o outro planejamento</option>
              {candidates.map(({ plan }) => (
                <option key={plan.id} value={plan.id}>
                  {periodReportPlanLabel(plan)}
                </option>
              ))}
            </select>
          )}
        </Field>
        {pairLoading && (
          <p role="status" className={textStyles.muted}>
            Conferindo as revisões salvas dos dois planejamentos.
          </p>
        )}
        {pairError && (
          <button type="button" className={buttonClass} disabled={disabled} onClick={retry}>
            Atualizar planejamentos
          </button>
        )}
        {preview && (
          <>
            <p>
              <strong>
                {displayDate(preview.startDate)} a {displayDate(preview.endDate)}
              </strong>
            </p>
            <ul className={layoutStyles.stackSmall}>
              {preview.sources.map(({ source }) => (
                <li key={source.id}>{periodReportPlanLabel(source)}</li>
              ))}
            </ul>
            {gap && (
              <p role={wholePeriod ? "alert" : "status"} className={wholePeriod ? textStyles.errorText : textStyles.muted}>
                {periodReportPlanLabel(gap.source)} sem dados operacionais em {gap.missing.map(displayDate).join(", ")}.
              </p>
            )}
            {needsSync && (
              <p role="alert" className={textStyles.errorText}>
                Atualize a equipe do planejamento em rascunho antes de gerar o relatório.
              </p>
            )}
            <fieldset disabled={disabled || needsSync} className={layoutStyles.stackSmall}>
              {pdf && (
                <Field label="Colaboradores" hint={encOnly ? "Somente ENC é emitido em PDF. A cobertura por horário exige turnos com jornada." : undefined}>
                  {id => (
                    <select
                      id={id}
                      className={controlClass}
                      value={encOnly ? "enc" : "all"}
                      onChange={event => {
                        setOnlyEnc(event.target.value === "enc");
                        setDate("");
                        setFeedback(null);
                      }}
                    >
                      <option value="all">Todos os colaboradores</option>
                      <option value="enc">Somente ENC (não subordinado a horário)</option>
                    </select>
                  )}
                </Field>
              )}
              {operational ? (
                <>
                  <fieldset className={layoutStyles.stackSmall}>
                    <legend>Seções do PDF do período</legend>
                    {preview.sections.map(section => (
                      <Check
                        key={section}
                        label={OPERATIONAL_REPORT_SECTION_LABELS[section]}
                        checked={selectedSections.includes(section)}
                        onChange={checked => {
                          setSections(previous => toggle(previous, section, checked));
                          setFeedback(null);
                        }}
                      />
                    ))}
                    {sectionNotice && (
                      <p role="status" className={textStyles.muted}>
                        {sectionNotice}
                      </p>
                    )}
                  </fieldset>
                  {acceptsDate && (
                    <Field
                      label={requiresDate ? "Dia do relatório" : "Dia da cobertura (opcional)"}
                      hint={!preview.bothHaveRoster ? "A seleção mostra somente os dias do planejamento com grade disponível." : undefined}
                    >
                      {id => (
                        <select
                          id={id}
                          className={controlClass}
                          value={selectedDate}
                          onChange={event => {
                            setDate(event.target.value);
                            setFeedback(null);
                          }}
                        >
                          {!requiresDate && <option value="">Período inteiro</option>}
                          {dates.map(day => (
                            <option key={day} value={day}>
                              {displayDate(day)}
                            </option>
                          ))}
                        </select>
                      )}
                    </Field>
                  )}
                </>
              ) : (
                <Field
                  label="Conteúdo do relatório do período"
                  hint={preview.referencesOnly ? "Um dos planejamentos tem apenas referências de horários." : undefined}
                >
                  {id => (
                    <select
                      id={id}
                      className={controlClass}
                      value={selectedMode}
                      disabled={preview.referencesOnly}
                      onChange={event => {
                        setMode(event.target.value as EscalaExportMode);
                        setFeedback(null);
                      }}
                    >
                      {!preview.referencesOnly && <option value="both">Folgas e horários</option>}
                      {!preview.referencesOnly && <option value="rest">Somente folgas</option>}
                      <option value="hours">{preview.referencesOnly ? "Horários e referências" : "Somente horários"}</option>
                    </select>
                  )}
                </Field>
              )}
              {availableSectors.length > 0 && (
                <details className={disclosureStyles.disclosure}>
                  <summary className={disclosureStyles.disclosureTrigger}>Filtrar setores{sectors.length > 0 ? ` (${sectors.length})` : ""}</summary>
                  <fieldset className={`${disclosureStyles.disclosureBody} ${layoutStyles.stackSmall}`}>
                    <legend className="sr-only">Setores do relatório do período</legend>
                    <p className={textStyles.muted}>
                      {dailyOnly ? "Sem seleção, inclui todos os setores disponíveis no dia." : "Sem seleção, inclui todos os setores disponíveis."}
                    </p>
                    {availableSectors.map(sector => (
                      <Check
                        key={sector}
                        label={sector}
                        checked={sectors.includes(sector)}
                        onChange={checked => {
                          setSectorFilter(previous =>
                            toggle(
                              previous.filter(value => availableSectors.includes(value)),
                              sector,
                              checked,
                            ),
                          );
                          setFeedback(null);
                        }}
                      />
                    ))}
                  </fieldset>
                </details>
              )}
              {noEnc ? (
                <p role="status" className={textStyles.muted}>
                  O período não tem colaboradores ENC. Escolha todos os colaboradores para continuar.
                </p>
              ) : noDailySectors ? (
                <p role="status" className={textStyles.muted}>
                  Não há setores com dados neste dia. Escolha outra data.
                </p>
              ) : (
                staleFilter && (
                  <>
                    <p role="status" className={textStyles.muted}>
                      {sectors.length
                        ? `Não há dados para ${unavailableSectors.join(", ")} com as opções atuais. Confira os setores antes de gerar.`
                        : "O filtro não encontra setores neste relatório."}
                    </p>
                    <button
                      type="button"
                      className={buttonClass}
                      onClick={() => {
                        setSectorFilter(sectors);
                        setFeedback(null);
                      }}
                    >
                      {sectors.length ? "Manter apenas os setores disponíveis" : "Limpar filtro de setores"}
                    </button>
                  </>
                )
              )}
              <div className={layoutStyles.actions}>
                {pdf && (
                  <button
                    type="button"
                    className={primaryClass}
                    disabled={blocked || loading || status?.state === "stale"}
                    onClick={() => void download("pdf")}
                  >
                    Gerar PDF de 21 a 20
                  </button>
                )}
                {xlsx && !encOnly && (
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={blocked || loading || status?.state === "stale"}
                    onClick={() => void download("xlsx")}
                  >
                    Gerar XLSX de 21 a 20
                  </button>
                )}
              </div>
            </fieldset>
            {status && (
              <p
                role={status.state === "error" || status.state === "stale" ? "alert" : "status"}
                className={status.state === "error" || status.state === "stale" ? textStyles.errorText : textStyles.muted}
              >
                {status.message}
              </p>
            )}
            {status?.state === "stale" && (
              <button type="button" className={buttonClass} disabled={disabled} onClick={retry}>
                Atualizar planejamentos
              </button>
            )}
          </>
        )}
      </div>
    </details>
  );
}
