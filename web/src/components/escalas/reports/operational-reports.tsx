"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { isPayrollPeriod } from "@/lib/escalas/calendar/planning-calendar";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { useMutation } from "@tanstack/react-query";
import {
  OPERATIONAL_REPORT_CONTENT_TYPE,
  OPERATIONAL_REPORT_PATH,
  OPERATIONAL_REPORT_PRESETS,
  OPERATIONAL_REPORT_SECTION_LABELS,
  OPERATIONAL_REPORT_SECTIONS,
  operationalReportCapabilities,
  operationalReportFilename,
  operationalReportOptionsSchema,
  reportDateRequired,
  serializeOperationalReportQuery,
  validateOperationalReportSelection,
  type OperationalReportSection,
} from "@/lib/escalas/reports/operational-report-contracts";
import { operationalReportContext } from "@/lib/escalas/reports/operational-report-context";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { downloadBlob } from "../../download-blob";
import { Check, controlClass, Field, panelClass } from "../controls";
import reportsStyles from "./reports.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { WORKFORCE_UPDATE_REQUIRES_ACCESS } from "../workspace/workspace-feedback-model";
import { Button } from "@/components/ui/button";

const mapWithTimeline: readonly OperationalReportSection[] = [...OPERATIONAL_REPORT_PRESETS.map.sections, "presence"];
const reportDateLabel = (day: string) => day.split("-").reverse().join("/");

/** `assertCurrent` recusa a entrega quando o pedido já não vale para a tela. */
async function requestReport(query: string, filename: string, signal: AbortSignal, assertCurrent: () => void) {
  const response = await fetch(`${OPERATIONAL_REPORT_PATH}?${query}`, { cache: "no-store", signal });
  assertCurrent();
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
    const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    const revisionChanged = response.status === 409 && body?.error?.code === "ESCALA_INVALID_OPERATIONAL_SELECTION";
    throw new Error(
      revisionChanged
        ? "A revisão mudou. Reabra o planejamento e confira o relatório novamente."
        : typeof body?.error?.message === "string"
          ? body.error.message
          : "Não foi possível preparar o relatório. Tente novamente.",
    );
  }
  if (!(response.headers.get("content-type") ?? "").toLowerCase().includes(OPERATIONAL_REPORT_CONTENT_TYPE))
    throw new Error("O servidor não retornou um PDF válido.");
  const blob = await response.blob();
  assertCurrent();
  if (!blob.size) throw new Error("O PDF retornado está vazio.");
  downloadBlob(blob, filename, 60_000);
}

type ReportFields = { sections: OperationalReportSection[]; selectedSectors: string[]; mapSectors: string[] | null; date: string };

export function OperationalReports({
  workspace,
  blockedReason,
  canUpdateTeam = false,
  workforceUpdateInWorkspace = false,
}: {
  workspace: EscalaWorkspace;
  blockedReason?: string;
  canUpdateTeam?: boolean;
  workforceUpdateInWorkspace?: boolean;
}) {
  const needsSync = workspace.status === "DRAFT" && workspace.workforce?.needsSync === true;
  const disabled = Boolean(blockedReason);
  const input = workspace.input;
  const reportContext = useMemo(() => {
    try {
      return operationalReportContext(workspace);
    } catch {
      return null;
    }
  }, [workspace]);
  const month = reportContext?.visibleMonth ?? "";
  const payroll = isPayrollPeriod(input);
  const hasRoster = reportContext?.hasRoster ?? false;
  const capabilities = operationalReportCapabilities(reportContext?.generationMode ?? "DAYS_AND_HOURS", hasRoster);
  const available = OPERATIONAL_REPORT_SECTIONS.filter(section => capabilities.sections.includes(section));
  const sectors = reportContext?.sectors.filter(sector => sector.trim()) ?? [];
  const dates = reportContext?.reportDates ?? [];
  const activeRequest = useRef<AbortController | null>(null);
  const context = `${workspace.id}:${workspace.revision}:${needsSync}:${disabled}`;
  const currentContext = useRef(context);
  currentContext.current = context;
  const [warning, setWarning] = useState("");
  const report = useMutation({
    gcTime: 0,
    retry: false,
    mutationFn: (request: { query: string; filename: string; signal: AbortSignal; context: string }) =>
      requestReport(request.query, request.filename, request.signal, () => {
        request.signal.throwIfAborted();
        if (currentContext.current !== request.context) throw new DOMException("O planejamento mudou.", "AbortError");
      }),
    // Um pedido cancelado não libera a vaga do que veio depois dele.
    onSettled: (_data, _error, request) => {
      if (activeRequest.current?.signal === request.signal) activeRequest.current = null;
    },
  });
  const { reset: resetReport } = report;
  useEffect(() => {
    void context;
    setWarning("");
    resetReport();
    return () => {
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, [context, resetReport]);
  const form = useForm<ReportFields>({
    defaultValues: {
      sections: hasRoster ? [...mapWithTimeline] : [...OPERATIONAL_REPORT_PRESETS.references.sections],
      selectedSectors: [],
      mapSectors: null,
      date: "",
    },
  });
  const [sections = [], selectedSectors = [], mapSectors = null, date] = useWatch({
    control: form.control,
    name: ["sections", "selectedSectors", "mapSectors", "date"],
  });
  const mapSectorId = useId();
  const sectionStatusId = useId();
  const stage = report.isPending ? "processing" : warning ? "warning" : report.isSuccess ? "done" : report.isError ? "error" : "ready";
  const message =
    warning ||
    (report.isSuccess ? "PDF preparado para download." : report.isError ? clientErrorMessage(report.error, "Não foi possível preparar o relatório.") : "");
  const selected = sections.filter(section => available.includes(section));
  const sectionStatus =
    selected.length === 0
      ? "Marque ao menos uma seção em Escolher seções do PDF."
      : selected.length === 1
        ? "1 seção selecionada."
        : `${selected.length} seções selecionadas.`;
  const firstDate = dates[0],
    lastDate = dates.at(-1);
  const selectedValidSectors = selectedSectors.filter(sector => sectors.includes(sector));
  const usesDate = reportDateRequired(selected);
  const isMap = selected.includes("coverage-map");
  const selectedMapSectors = mapSectors?.filter(sector => sectors.includes(sector)) ?? [];
  const mapSectorsMissing = isMap && mapSectors !== null && !selectedMapSectors.length;
  const defaultDate = usesDate ? (dates.find(day => !input.policy.closedDates.includes(day)) ?? dates[0] ?? "") : "";
  const selectedDate = dates.includes(date) ? date : defaultDate;
  /** A new choice invalidates the outcome shown for the previous one. */
  function choose<Field extends keyof ReportFields>(field: Field, value: ReportFields[Field]) {
    form.setValue(field, value as never);
    setWarning("");
    resetReport();
  }
  function preset(key: keyof typeof OPERATIONAL_REPORT_PRESETS) {
    const presetSections = key === "map" ? mapWithTimeline : OPERATIONAL_REPORT_PRESETS[key].sections;
    choose(
      "sections",
      presetSections.filter(section => available.includes(section)),
    );
  }
  function toggleSection(section: OperationalReportSection, enabled: boolean) {
    const previous = form.getValues("sections");
    choose("sections", enabled ? [...new Set([...previous, section])] : previous.filter(value => value !== section));
  }
  function download() {
    if (activeRequest.current || disabled || needsSync || !reportContext || mapSectorsMissing) return;
    const parsed = operationalReportOptionsSchema.safeParse({
      workspaceId: workspace.id,
      revision: workspace.revision,
      month,
      format: "pdf",
      sections: selected,
      sectors: isMap ? selectedMapSectors : selectedValidSectors,
      ...(selectedDate && (usesDate || selected.includes("coverage")) ? { date: selectedDate } : {}),
    });
    const issue = parsed.success
      ? validateOperationalReportSelection(parsed.data, reportContext)[0]?.message
      : (parsed.error.issues[0]?.message ?? "Confira as opções do relatório.");
    resetReport();
    setWarning(issue ?? "");
    if (!parsed.success || issue) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    report.mutate({
      query: serializeOperationalReportQuery(parsed.data),
      filename: operationalReportFilename(input.branchCode, parsed.data, payroll),
      signal: controller.signal,
      context,
    });
  }
  const labels = { ready: "Pronto", processing: "Processando", done: "Concluído", warning: "Aviso", error: "Falha" };
  const presetSections = isMap ? selected.filter(section => section !== "presence") : selected;
  const chosenPreset = Object.values(OPERATIONAL_REPORT_PRESETS).find(
    item => item.sections.length === presetSections.length && item.sections.every(section => presetSections.includes(section)),
  );
  return (
    <section className={panelClass} aria-labelledby="operational-reports-title">
      <details>
        <summary className={reportsStyles.reportSummary}>
          <h4 id="operational-reports-title" className={reportsStyles.reportTitle}>
            Relatórios e gráficos PDF
          </h4>
          <span className={textStyles.muted}>Mapa de cobertura, planejamento mensal, conferir um dia e jornadas.</span>
        </summary>
        <div className={`${disclosureStyles.disclosureBody} ${layoutStyles.stackSmall}`}>
          <p className={textStyles.muted}>
            Filial {input.branchCode} · {payroll ? "competência 21 a 20" : "mês"} {month || "não informado"} · revisão salva {workspace.revision}.
            {firstDate &&
              lastDate &&
              ` Dias disponíveis no relatório: ${reportDateLabel(firstDate)}${firstDate !== lastDate ? ` a ${reportDateLabel(lastDate)}` : ""}.`}
          </p>
          {!hasRoster && month && (
            <p role="status" className={textStyles.muted}>
              Sem grade calculada: estão disponíveis apenas jornadas e variantes.
            </p>
          )}
          {!month && (
            <p role="alert" className={textStyles.errorText}>
              Este planejamento não informa o mês visível. Atualize o planejamento antes de gerar o relatório.
            </p>
          )}
          {needsSync
            ? !(canUpdateTeam && workforceUpdateInWorkspace) && (
                <p role="status" className={textStyles.muted}>
                  {canUpdateTeam ? <a href="#escala-workforce-sync">Atualize a equipe do rascunho para gerar relatórios.</a> : WORKFORCE_UPDATE_REQUIRES_ACCESS}
                </p>
              )
            : blockedReason && (
                <p role="status" className={textStyles.muted}>
                  {blockedReason}
                </p>
              )}
          <fieldset disabled={disabled || needsSync || stage === "processing"} className={layoutStyles.stackSmall}>
            <fieldset className={reportsStyles.reportChoices}>
              <legend className="sr-only">Modelos de relatório</legend>
              {(Object.keys(OPERATIONAL_REPORT_PRESETS) as (keyof typeof OPERATIONAL_REPORT_PRESETS)[])
                .filter(key => OPERATIONAL_REPORT_PRESETS[key].sections.every(section => available.includes(section)))
                .map(key => (
                  <Button key={key} type="button" aria-pressed={chosenPreset === OPERATIONAL_REPORT_PRESETS[key]} onClick={() => preset(key)}>
                    {OPERATIONAL_REPORT_PRESETS[key].label}
                  </Button>
                ))}
            </fieldset>
            <div>
              <h5 className={chosenPreset ? "sr-only" : reportsStyles.reportTitle}>{chosenPreset?.label ?? "Relatório personalizado"}</h5>
              {isMap && (
                <p className={textStyles.muted}>
                  Períodos de trabalho, pausas, picos e faixas frágeis do dia. Pausa não conta como presença. Mínimo cadastrado e referência estimada aparecem
                  separados.
                </p>
              )}
            </div>
            {(usesDate || selected.includes("coverage")) && (
              <Field
                label={isMap ? "Dia do mapa de cobertura" : usesDate ? "Data do mapa diário (obrigatória)" : "Data da cobertura (opcional)"}
                hint={dates.length ? undefined : "Este planejamento não tem dias disponíveis para o relatório."}
              >
                {id => (
                  <select
                    id={id}
                    className={controlClass}
                    required={usesDate}
                    value={selectedDate}
                    disabled={!dates.length}
                    onChange={event => choose("date", event.target.value)}
                  >
                    {!usesDate && <option value="">Todo o período disponível</option>}
                    {dates.map(day => (
                      <option key={day} value={day}>
                        {reportDateLabel(day)}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            )}
            {isMap && sectors.length > 0 && (
              <fieldset className={layoutStyles.stackSmall} aria-describedby={`${mapSectorId}-hint`}>
                <legend>Setores do mapa</legend>
                <p id={`${mapSectorId}-hint`} className={textStyles.muted}>
                  Cada setor começa em uma nova página do mesmo PDF.
                </p>
                <div className={layoutStyles.actions}>
                  <label className={formStyles.check}>
                    <input
                      className={formStyles.checkInput}
                      type="radio"
                      name={mapSectorId}
                      checked={mapSectors === null}
                      onChange={() => choose("mapSectors", null)}
                    />{" "}
                    Todos os setores
                  </label>
                  <label className={formStyles.check}>
                    <input
                      className={formStyles.checkInput}
                      type="radio"
                      name={mapSectorId}
                      checked={mapSectors !== null}
                      onChange={() => choose("mapSectors", [])}
                    />{" "}
                    Escolher setores
                  </label>
                </div>
                {mapSectors !== null && (
                  <>
                    <div className={layoutStyles.actions}>
                      {sectors.map(sector => (
                        <Check
                          key={sector}
                          label={sector}
                          checked={selectedMapSectors.includes(sector)}
                          onChange={enabled => {
                            const previous = form.getValues("mapSectors") ?? [];
                            choose("mapSectors", enabled ? [...previous, sector] : previous.filter(value => value !== sector));
                          }}
                        />
                      ))}
                    </div>
                    <p role="status" className={textStyles.muted}>
                      {!selectedMapSectors.length
                        ? "Marque ao menos um setor."
                        : selectedMapSectors.length === 1
                          ? "1 setor selecionado."
                          : `${selectedMapSectors.length} setores selecionados.`}
                    </p>
                  </>
                )}
              </fieldset>
            )}
            {isMap && available.includes("presence") && (
              <Check
                label="Incluir linha do tempo por colaborador"
                checked={selected.includes("presence")}
                onChange={enabled => toggleSection("presence", enabled)}
              />
            )}
            <details className={disclosureStyles.disclosure}>
              <summary className={disclosureStyles.disclosureTrigger}>Escolher seções do PDF</summary>
              <div className={`${disclosureStyles.disclosureBody} ${layoutStyles.stackSmall}`}>
                <fieldset className={reportsStyles.reportSections}>
                  <legend>Seções do PDF</legend>
                  {available
                    .filter(section => !isMap || section !== "presence")
                    .map(section => (
                      <Check
                        key={section}
                        label={OPERATIONAL_REPORT_SECTION_LABELS[section]}
                        checked={selected.includes(section)}
                        onChange={enabled => toggleSection(section, enabled)}
                      />
                    ))}
                </fieldset>
              </div>
            </details>
            {!isMap && sectors.length > 0 && (
              <details className={disclosureStyles.disclosure}>
                <summary className={disclosureStyles.disclosureTrigger}>
                  Filtrar setores
                  {selectedValidSectors.length ? ` (${selectedValidSectors.length} selecionado${selectedValidSectors.length === 1 ? "" : "s"})` : " (opcional)"}
                </summary>
                <fieldset className={`${disclosureStyles.disclosureBody} ${layoutStyles.stackSmall}`}>
                  <legend className="sr-only">Setores do relatório</legend>
                  <p className={textStyles.muted}>Sem seleção, inclui todos os setores.</p>
                  {sectors.map(sector => (
                    <label key={sector} className={formStyles.check}>
                      <input
                        className={formStyles.checkInput}
                        type="checkbox"
                        checked={selectedValidSectors.includes(sector)}
                        onChange={event => {
                          const previous = form.getValues("selectedSectors");
                          choose("selectedSectors", event.target.checked ? [...previous, sector] : previous.filter(value => value !== sector));
                        }}
                      />{" "}
                      {sector}
                    </label>
                  ))}
                </fieldset>
              </details>
            )}
            <p id={sectionStatusId} role="status" className={selected.length ? textStyles.muted : textStyles.errorText}>
              {sectionStatus}
            </p>
            <div className={layoutStyles.actions}>
              <Button
                type="button"
                variant="primary"
                disabled={!month || !selected.length || (usesDate && !selectedDate) || mapSectorsMissing}
                onClick={download}
                aria-describedby={sectionStatusId}
              >
                {isMap ? "Gerar PDF do mapa" : "Gerar PDF operacional"}
              </Button>
            </div>
          </fieldset>
          {stage !== "ready" && (
            <p role={stage === "error" ? "alert" : "status"} className={stage === "error" || stage === "warning" ? textStyles.errorText : textStyles.muted}>
              <strong>{labels[stage]}.</strong> {message}
            </p>
          )}
        </div>
      </details>
    </section>
  );
}
