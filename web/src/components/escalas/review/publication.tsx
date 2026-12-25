"use client";

import { defaultEscalaExportMode } from "@/lib/escalas/hours/clock-suggestion";
import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { workbookHistoryDates } from "@/lib/escalas/dates";
import { HOURS_WITHOUT_DAILY_SCHEDULE_LABEL } from "@/lib/escalas/export/export-labels";
import { isHoursReferenceOnly } from "@/lib/escalas/hours/hours-reference";
import type { EscalaExportMode } from "@/lib/escalas/presentation/presentation";
import type { EscalaDisplayOrder } from "@/lib/escalas/presentation/order";
import { isPayrollPeriod } from "@/lib/escalas/calendar/planning-calendar";
import { canExportSavedDraftPdf } from "@/lib/escalas/export/saved-draft-pdf";
import type { EscalaIssue, EscalaValidation, EscalaWorkspace } from "@/lib/escalas/types";
import { isInformationalCoverageIssue } from "@/lib/escalas/validation/validation-coverage";
import { Check, controlClass, Field, panelClass, primaryClass } from "../controls";
import { displayDate, responseMessage } from "../workspace/workspace-model";
import { ProcessingBar } from "../workspace/workspace-feedback";
import { DRAFT_SAVE_REQUIRES_ACCESS, WORKFORCE_UPDATE_REQUIRES_ACCESS } from "../workspace/workspace-feedback-model";
import { isReviewedRevisionCurrent, type ReviewedRevision } from "./publication-review";
import { hasHourReferences } from "../rules/generation-mode-option";
import { FixedRestPublicationNotice } from "../holidays/fixed-rest-publication-notice";
import reviewStyles from "./review.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";
import { Button } from "@/components/ui/button";

type Format = "pdf" | "xlsx";
function exportFailure(cause: Error) {
  if (cause instanceof TypeError) return "A conexão caiu durante a geração. Confira a internet e tente novamente.";
  return cause.name !== "TimeoutError" ? cause.message : "A geração demorou mais que o esperado. O rascunho foi preservado. Tente novamente.";
}

type FileState = {
  url: string;
  filename: string;
  workspaceId: string;
  revision: number;
  mode: EscalaExportMode;
  order?: EscalaDisplayOrder;
  draftForReview: boolean;
};
const CONTENT = { rest: "Folgas", hours: "Horários", both: "Folgas e horários" };

function ApprovalCoverageWarnings({ issues }: { issues: EscalaIssue[] }) {
  const unique = [...new Set(issues.map(issue => [issue.date ? displayDate(issue.date) : "", issue.message].filter(Boolean).join(" · ")))];
  return (
    <div id="escala-publication-estimates" className={layoutStyles.stackSmall}>
      <p>
        <strong>Avisos de cobertura estimada ({unique.length})</strong>
      </p>
      <p>Confira a necessidade real da operação. Estes avisos não impedem a aprovação interna.</p>
      <ul className="list-disc pl-5">
        {unique.slice(0, 3).map(message => (
          <li key={message}>{message}</li>
        ))}
      </ul>
      {unique.length > 3 && (
        <details>
          <summary className={disclosureStyles.disclosureTrigger}>Ver mais {unique.length - 3}</summary>
          <ul className="list-disc pl-5">
            {unique.slice(3).map(message => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function ApprovalBlockers({ issues, workspace }: { issues: EscalaIssue[]; workspace: EscalaWorkspace }) {
  const people = new Map(
    workspace.input.employees.map(person => [person.id, person.name ? `${person.name} (matrícula ${person.registration})` : person.registration]),
  );
  const missingDays = issues.filter(issue => issue.code === "DAY_PENDING");
  const confirmedDeficits = issues.filter(issue => issue.code === "COVERAGE_DEFICIT");
  const otherIssues = issues.filter(issue => issue.code !== "DAY_PENDING" && issue.code !== "COVERAGE_DEFICIT");
  const examples = (items: EscalaIssue[], label: (issue: EscalaIssue) => string) => {
    const unique = [...new Map(items.map(issue => [JSON.stringify([issue.code, issue.employeeId, issue.date, issue.message]), issue]))];
    return (
      <ul className="list-disc pl-5">
        {unique.slice(0, 3).map(([key, issue]) => (
          <li key={key}>{label(issue)}</li>
        ))}
        {unique.length > 3 && <li>A lista completa está em Erros e Avisos, no topo desta aba ({unique.length - 3} a mais).</li>}
      </ul>
    );
  };
  return (
    <div id="escala-publication-blockers" className={`${layoutStyles.stackSmall} text-sm`} aria-live="polite">
      {missingDays.length > 0 && (
        <div>
          <p>
            <strong>Dias sem marcação ({missingDays.length})</strong>
          </p>
          <p>
            {workspace.input.scheduleWorkbookDates
              ? "Confira a planilha e ajuste somente os dias indicados na grade, conforme as marcações corretas."
              : "Confira e preencha os dias indicados na grade."}
          </p>
          {examples(missingDays, issue => {
            const person = issue.employeeId ? people.get(issue.employeeId) : undefined;
            return [issue.date ? displayDate(issue.date) : undefined, person].filter(Boolean).join(" · ") || issue.message;
          })}
        </div>
      )}
      {confirmedDeficits.length > 0 && (
        <div>
          <p>
            <strong>Mínimos confirmados não atendidos ({confirmedDeficits.length})</strong>
          </p>
          <p>Confira a equipe e os horários das faixas indicadas.</p>
          {examples(confirmedDeficits, issue => (issue.date ? `${displayDate(issue.date)} · ${issue.message}` : issue.message))}
        </div>
      )}
      {otherIssues.length > 0 && (
        <div>
          <p>
            <strong>Outros ajustes antes de publicar ({otherIssues.length})</strong>
          </p>
          {examples(otherIssues, issue => (issue.date ? `${displayDate(issue.date)} · ${issue.message}` : issue.message))}
        </div>
      )}
    </div>
  );
}

export function Publication({
  workspace,
  validation,
  dirty,
  busy,
  outdated: draftOutdated = false,
  view,
  mode,
  order,
  onModeChange,
  onPublish,
  onReopen,
  onRegenerate,
  onPrepare,
  isCurrent,
  candidatePending = false,
  canUseCandidate = false,
  onUseCandidate,
  workforceUpdateInWorkspace = false,
  onExportStateChange,
}: {
  workspace: EscalaWorkspace;
  validation: EscalaValidation | null;
  dirty: boolean;
  busy: boolean;
  outdated?: boolean;
  mode?: EscalaExportMode;
  onModeChange?: (mode: EscalaExportMode) => void;
  view?: "files" | "review";
  order?: EscalaDisplayOrder;
  onPublish: () => void;
  onReopen?: () => void;
  onRegenerate?: () => void;
  onPrepare?: () => Promise<EscalaWorkspace | null>;
  isCurrent?: (workspace: EscalaWorkspace) => boolean;
  candidatePending?: boolean;
  canUseCandidate?: boolean;
  onUseCandidate?: () => void;
  workforceUpdateInWorkspace?: boolean;
  onExportStateChange?: (request: symbol, active: boolean) => void;
}) {
  const hoursOnly = workspace.input.generationMode === "HOURS_ONLY";
  const referencesOnly = isHoursReferenceOnly(workspace.input);
  const history = workbookHistoryDates(workspace.input);
  const hasAssignments = workspace.input.assignments.some(day => !history.has(day.date));
  const [localMode, setLocalMode] = useState<EscalaExportMode>(() => mode ?? defaultEscalaExportMode(workspace.input, hoursOnly));
  const selectedMode = hoursOnly ? "hours" : (mode ?? localMode);
  const access = useEscalaClientAccess();
  const branchCode = workspace.input.branchCode;
  const canDownload = (format: Format) => canDisplayEscalaAction(access, `export.schedule.${format}`, branchCode);
  const allowedFormats = (["pdf", "xlsx"] as const).filter(canDownload);
  const draftPdfAvailable = allowedFormats.includes("pdf") && canExportSavedDraftPdf(workspace);
  const published = workspace.status === "PUBLISHED";
  const outdated = !published && draftOutdated;
  const needsSync = !published && workspace.workforce?.needsSync === true;
  const canSaveDraft = !published && workspace.canEdit && canDisplayEscalaAction(access, "workspace.save", branchCode);
  const unsavableChanges = dirty && !canSaveDraft;
  const canRegenerate = !published && onRegenerate && canDisplayEscalaAction(access, "schedule.generate", branchCode) && (!dirty || canSaveDraft);
  const canApplyCandidate = canUseCandidate && Boolean(onUseCandidate);
  const canPublish = canDisplayEscalaAction(access, "workspace.publish", branchCode) && workspace.canPublish;
  const canReopen = canDisplayEscalaAction(access, "workspace.reopen", branchCode) && Boolean(onReopen);
  const canReview = published ? canReopen : canPublish;
  const [reviewed, setReviewed] = useState<ReviewedRevision | null>(null);
  const reviewOutdated = !published && (outdated || needsSync);
  const confirmed = isReviewedRevisionCurrent(reviewed, workspace, dirty, reviewOutdated);
  useEffect(() => {
    setReviewed(previous => (canReview && isReviewedRevisionCurrent(previous, workspace, dirty, reviewOutdated) ? previous : null));
  }, [workspace, dirty, reviewOutdated, canReview]);
  const [files, setFiles] = useState<Partial<Record<Format, FileState>>>({});
  const urls = useRef(new Set<string>());
  const mounted = useRef(false);
  const inFlight = useRef(false);
  const latest = useRef({ workspace, dirty, outdated, needsSync, selectedMode, order, access });
  latest.current = { workspace, dirty, outdated, needsSync, selectedMode, order, access };
  useEffect(() => {
    mounted.current = true;
    const owned = urls.current;
    return () => {
      mounted.current = false;
      owned.forEach(url => {
        URL.revokeObjectURL(url);
      });
      owned.clear();
    };
  }, []);
  const generation = useMutation({ gcTime: 0, retry: false, mutationFn: deliver });
  const exporting = generation.isPending ? generation.variables.format : null;
  const error = generation.error ? exportFailure(generation.error) : "";
  const [exportHidden, setExportHidden] = useState(false);
  if (!exporting && exportHidden) setExportHidden(false);
  const hasReferences = hasHourReferences(workspace.input);
  const unavailable = busy || needsSync || Boolean(exporting) || (hoursOnly ? !hasReferences : !hasAssignments);
  const blocked = unavailable || outdated;
  const isDraftPdf = (format: Format) => format === "pdf" && draftPdfAvailable;
  const exportBlocked = (format: Format) => unavailable || unsavableChanges || (outdated && !isDraftPdf(format));
  const ready = !referencesOnly && canPublish && !dirty && !blocked && Boolean(validation?.readyToPublish) && !published;
  const readyToReopen = published && canReopen && !dirty && !busy && !exporting;
  const blockers =
    !published && !referencesOnly && !dirty && !blocked && validation?.readyToPublish === false
      ? validation.issues.filter(issue => issue.severity !== "WARNING")
      : [];
  const estimates = !published && !referencesOnly && !dirty && !blocked ? (validation?.issues.filter(isInformationalCoverageIssue) ?? []) : [];
  const confirmRevision = (checked: boolean) =>
    setReviewed(checked ? { workspaceId: workspace.id, revision: workspace.revision, input: workspace.input } : null);
  // Explain existing publication gates without changing eligibility or pretending that estimates are approved.
  const approvalGuidance = published
    ? canReopen
      ? "Esta revisão publicada permanece congelada. A reabertura cria um rascunho separado; as mudanças só valem após nova publicação."
      : "Esta é a revisão publicada da filial."
    : needsSync
      ? canSaveDraft
        ? "Use “Atualizar somente o necessário” antes de confirmar a revisão."
        : WORKFORCE_UPDATE_REQUIRES_ACCESS
      : referencesOnly
        ? "Os horários foram salvos, mas ainda não há uma escala diária para publicar."
        : outdated
          ? "A grade está desatualizada. Gere e aplique uma proposta atualizada antes de publicar."
          : dirty
            ? "Há alterações ainda não salvas. Salve a grade antes de confirmar esta revisão."
            : busy || exporting
              ? "Conclua a operação em andamento antes de confirmar esta revisão."
              : hoursOnly && !hasReferences
                ? "Cadastre referências de horários válidas antes de publicar."
                : !hasAssignments
                  ? "Gere e aplique uma grade antes de confirmar a publicação."
                  : !validation?.readyToPublish
                    ? "Confira as pendências da validação. Esta revisão ainda não está pronta para publicar."
                    : "Confira a revisão salva e marque a confirmação antes de publicar.";

  const isDownloadCurrent = (file: FileState | undefined, format: Format) =>
    Boolean(
      canDownload(format) &&
        file &&
        file.workspaceId === workspace.id &&
        file.revision === workspace.revision &&
        file.mode === selectedMode &&
        file.order === order &&
        file.draftForReview === isDraftPdf(format) &&
        !dirty &&
        (!outdated || file.draftForReview) &&
        !needsSync,
    );

  async function deliver({ format, request, capturedMode }: { format: Format; request: symbol; capturedMode: EscalaExportMode }) {
    try {
      const snapshot = published ? workspace : onPrepare ? await onPrepare() : dirty ? null : workspace;
      if (!mounted.current) return;
      if (!snapshot) throw new Error("O rascunho ainda não foi salvo. Use Tentar salvar e gere o arquivo após a confirmação.");
      if (snapshot.status === "DRAFT" && snapshot.workforce?.needsSync) throw new Error("Use “Atualizar somente o necessário” antes de gerar arquivos.");
      if (snapshot.input.branchCode !== branchCode || !canDisplayEscalaAction(latest.current.access, `export.schedule.${format}`, branchCode))
        throw new Error("A filial ou o acesso mudou. Confira a revisão antes de gerar o arquivo.");
      const draftForReview = format === "pdf" && canExportSavedDraftPdf(snapshot);
      const params = new URLSearchParams({ id: snapshot.id, revision: String(snapshot.revision), format, mode: capturedMode, projection: "BASIC_SCHEDULE" });
      if (order) params.set("order", order);
      if (draftForReview) params.set("draft", "true");
      const response = await fetch(`/api/escalas/export?${params.toString()}`, { cache: "no-store", signal: AbortSignal.timeout(60_000) });
      if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(
          response.status === 401
            ? "Sua sessão terminou. Entre novamente para gerar o arquivo."
            : response.status >= 500
              ? "Não foi possível gerar o arquivo agora. Aguarde um instante e tente novamente."
              : responseMessage(body),
        );
      }
      const type = response.headers.get("content-type") ?? "";
      if (!(format === "pdf" ? type.includes("application/pdf") : type.includes("spreadsheetml")))
        throw new Error("O servidor não retornou o formato solicitado. Tente gerar o arquivo novamente.");
      const blob = await response.blob();
      if (!mounted.current) return;
      if (!blob.size) throw new Error("O arquivo retornou vazio. Seus dados foram preservados; tente novamente.");
      const current = latest.current;
      if (
        (isCurrent ? !isCurrent(snapshot) : current.workspace.id !== snapshot.id || current.workspace.revision !== snapshot.revision || current.dirty) ||
        current.workspace.input.branchCode !== branchCode ||
        !canDisplayEscalaAction(current.access, `export.schedule.${format}`, branchCode) ||
        current.needsSync ||
        (current.outdated && !draftForReview) ||
        current.selectedMode !== capturedMode ||
        current.order !== order
      )
        throw new Error("O cenário mudou enquanto o arquivo era gerado. Gere novamente para baixar a revisão atual.");
      const url = URL.createObjectURL(blob);
      urls.current.add(url);
      const old = files[format];
      if (old) {
        URL.revokeObjectURL(old.url);
        urls.current.delete(old.url);
      }
      const period = isPayrollPeriod(snapshot.input)
        ? `${snapshot.input.startDate}-a-${snapshot.input.endDate}`
        : (snapshot.input.visibleMonth ?? snapshot.input.startDate);
      const filename = `escala-${snapshot.input.branchCode.replace(/[^a-zA-Z0-9_-]/g, "-")}-${period}-r${snapshot.revision}-${capturedMode}${draftForReview ? "-rascunho" : ""}.${format}`;
      setFiles(previous => ({
        ...previous,
        [format]: { url, filename, workspaceId: snapshot.id, revision: snapshot.revision, mode: capturedMode, order, draftForReview },
      }));
    } finally {
      inFlight.current = false;
      onExportStateChange?.(request, false);
    }
  }

  function prepare(format: Format) {
    if (!canDownload(format) || exportBlocked(format) || inFlight.current) return;
    const request = Symbol();
    inFlight.current = true;
    onExportStateChange?.(request, true);
    generation.mutate({ format, request, capturedMode: selectedMode });
  }

  const fileControls = view !== "review" && (
    <>
      {!(needsSync && canSaveDraft && workforceUpdateInWorkspace) && !(view === "files" && !needsSync && !unsavableChanges && !dirty) && (
        <p role="status" className={textStyles.muted}>
          {needsSync ? (
            canSaveDraft ? (
              <a href="#escala-workforce-sync">Use “Atualizar somente o necessário” para gerar arquivos.</a>
            ) : (
              WORKFORCE_UPDATE_REQUIRES_ACCESS
            )
          ) : unsavableChanges ? (
            DRAFT_SAVE_REQUIRES_ACCESS
          ) : dirty ? (
            "Grade atual com alterações: o salvamento será confirmado antes de gerar o arquivo, que usará a revisão retornada."
          ) : (
            `Exportação da grade atual salva · revisão ${workspace.revision}.`
          )}
        </p>
      )}
      {candidatePending && (
        <section className={layoutStyles.stackSmall} aria-label="Proposta candidata pendente">
          <p>
            Há uma proposta candidata ainda não aplicada. PDF e XLSX usam a revisão salva da grade atual.{" "}
            {canApplyCandidate
              ? "Para exportar a candidata, aplique-a à grade e depois gere o arquivo."
              : "Você pode exportar a grade atual quando ela estiver disponível. Para exportar a candidata, aguarde a atualização da grade por uma pessoa autorizada."}
          </p>
          {canApplyCandidate && (
            <Button type="button" variant="primary" disabled={busy || Boolean(exporting)} onClick={onUseCandidate}>
              Usar proposta na grade
            </Button>
          )}
        </section>
      )}
      {allowedFormats.length > 0 && (
        <>
          <Field label="Conteúdo do PDF e XLSX">
            {id => (
              <select
                id={id}
                className={controlClass}
                disabled={Boolean(exporting) || hoursOnly}
                value={selectedMode}
                onChange={event => {
                  const value = event.target.value as EscalaExportMode;
                  if (onModeChange) onModeChange(value);
                  else setLocalMode(value);
                }}
              >
                {!hoursOnly && <option value="rest">Somente escala de folgas</option>}
                <option value="hours">{referencesOnly ? HOURS_WITHOUT_DAILY_SCHEDULE_LABEL : "Somente escala de horários"}</option>
                {!hoursOnly && <option value="both">Folgas e horários</option>}
              </select>
            )}
          </Field>
          {referencesOnly && (
            <p className={textStyles.muted}>
              Arquivo de referências: ainda não há distribuição completa dos dias. Não representa presença diária nem cobertura garantida.
            </p>
          )}
          <div className={reviewStyles.fileGrid}>
            {allowedFormats.map(format => {
              const file = files[format];
              const current = file && isDownloadCurrent(file, format);
              const label = isDraftPdf(format) ? "PDF do rascunho" : format.toUpperCase();
              return (
                <article key={format} className={reviewStyles.fileCard} aria-label={`Arquivo ${label}`}>
                  <div>
                    <h3 className="font-semibold">{label}</h3>
                    <p className={textStyles.muted}>
                      {exporting === format ? "Processando…" : current ? "Pronto para baixar" : file ? "Desatualizado — gere novamente" : "Ainda não gerado"}
                    </p>
                  </div>
                  {current && (
                    <a href={file.url} download={file.filename} className={primaryClass}>
                      Baixar {label}
                    </a>
                  )}
                  <Button type="button" variant={current ? "default" : "primary"} disabled={exportBlocked(format)} onClick={() => prepare(format)}>
                    {exporting === format ? "Gerando…" : `Gerar ${label}`}
                  </Button>
                </article>
              );
            })}
          </div>
        </>
      )}
      {!needsSync && draftPdfAvailable ? (
        <p className="text-sm">
          Rascunho para conferência. O PDF usa as marcações da revisão salva e avisa que há pendências. Confira a validação antes de aprovar a grade.
        </p>
      ) : !needsSync && outdated ? (
        <div className={layoutStyles.stackSmall}>
          <p className="text-sm">
            {canRegenerate
              ? "A grade está desatualizada. Gere uma nova proposta. Os arquivos ficarão disponíveis depois que a grade for atualizada e salva."
              : "A grade está desatualizada. Aguarde que uma pessoa autorizada atualize e salve a grade para gerar os arquivos."}
          </p>
          {canRegenerate && (
            <Button type="button" disabled={busy || Boolean(exporting)} onClick={onRegenerate}>
              Ir para montar escala
            </Button>
          )}
        </div>
      ) : (
        !needsSync &&
        dirty &&
        canSaveDraft && <p className="text-sm">Ao gerar o arquivo, o salvamento será confirmado primeiro. Uma falha não descarta suas edições.</p>
      )}
      {exporting && (
        <div className={exportHidden ? undefined : feedbackStyles.floatingStatus}>
          <div className={exportHidden ? layoutStyles.stackSmall : feedbackStyles.floatingCard}>
            <p className={feedbackStyles.feedbackHeader}>Preparando {exporting.toUpperCase()}…</p>
            <ProcessingBar label={`Preparando ${exporting.toUpperCase()} da revisão correta`} />
            {!exportHidden && (
              <div className={`${layoutStyles.actions} ui-actions`}>
                <Button type="button" onClick={() => setExportHidden(true)}>
                  Ocultar janela
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
      <p role="status" aria-live="polite" className="sr-only">
        {exporting ? "Arquivo em processamento" : allowedFormats.some(format => isDownloadCurrent(files[format], format)) ? "Arquivo pronto para baixar" : ""}
      </p>
      {error && (
        <p role="alert" className={textStyles.errorText}>
          {error}
        </p>
      )}
    </>
  );
  const reviewControls = view !== "files" && canReview && (
    <>
      {!published && <p className="text-sm">O salvamento automático não publica. A aprovação exige revisão conferida e perfil autorizado.</p>}
      <p id="escala-publication-guidance" className={textStyles.muted}>
        {approvalGuidance}
      </p>
      {blockers.length > 0 && <ApprovalBlockers issues={blockers} workspace={workspace} />}
      {estimates.length > 0 && <ApprovalCoverageWarnings issues={estimates} />}
      {!published && <FixedRestPublicationNotice workspace={workspace} />}
      {published ? (
        onReopen && (
          <>
            <Check
              label={`Quero reabrir a revisão ${workspace.revision} da filial ${branchCode} como rascunho`}
              checked={confirmed}
              disabled={!readyToReopen}
              onChange={confirmRevision}
            />
            <Button
              type="button"
              aria-describedby="escala-publication-guidance"
              disabled={!readyToReopen || !confirmed}
              onClick={() => {
                if (readyToReopen && confirmed) onReopen();
              }}
            >
              Reabrir como rascunho
            </Button>
          </>
        )
      ) : (
        <>
          <Check label={`Conferi esta revisão da filial ${branchCode}`} checked={confirmed} disabled={!ready} onChange={confirmRevision} />
          <Button
            type="button"
            aria-describedby={[
              "escala-publication-guidance",
              blockers.length && "escala-publication-blockers",
              estimates.length && "escala-publication-estimates",
            ]
              .filter(Boolean)
              .join(" ")}
            disabled={!ready || !confirmed}
            onClick={() => {
              if (ready && confirmed) onPublish();
            }}
          >
            Publicar proposta
          </Button>
        </>
      )}
    </>
  );
  const title = view === "files" ? "Baixar escala" : view === "review" ? "Conferência" : "Arquivos do planejamento";
  const titleId = view ? `escala-publication-${view}-title` : "escala-publication-title";
  const period = isPayrollPeriod(workspace.input)
    ? `${displayDate(workspace.input.startDate)} a ${displayDate(workspace.input.endDate)}`
    : (workspace.input.visibleMonth ?? workspace.input.startDate);

  return (
    <section className={panelClass} aria-labelledby={titleId}>
      <div>
        <h2 id={titleId} className={textStyles.sectionTitle}>
          {title}
        </h2>
        <p className={textStyles.subtitle}>
          Filial {branchCode} · {period} · revisão salva {workspace.revision}
          {view !== "review" && ` · ${CONTENT[selectedMode]}`}
        </p>
        {view !== "review" && order && (
          <p className={textStyles.muted}>Ordenação das linhas: {order === "name" ? "setor e nome" : "setor, cargo, horário e nome"}.</p>
        )}
      </div>
      {fileControls}
      {view !== "files" &&
        (canReview ? (
          view === "review" ? (
            <div className={layoutStyles.stackSmall}>
              <h3 className="font-semibold">Aprovação interna (opcional)</h3>
              {reviewControls}
            </div>
          ) : (
            <details>
              <summary className={disclosureStyles.disclosureTrigger}>Aprovação interna (opcional)</summary>
              {reviewControls}
            </details>
          )
        ) : (
          <p className={textStyles.muted}>{published ? "Revisão publicada e preservada." : "Rascunho não publicado."}</p>
        ))}
    </section>
  );
}
