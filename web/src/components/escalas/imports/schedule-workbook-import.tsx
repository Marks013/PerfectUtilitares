"use client";

import { ChevronDown, FileSpreadsheet } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { parseRetryAfterSeconds, retryAfterInstruction } from "@/lib/api/retry-after";
import { isDate } from "@/lib/escalas/dates";
import {
  scheduleWorkbookAbsenceRequestSchema,
  scheduleWorkbookDiagnosticsSchema,
  workbookManualClockChoicesSchema,
  type ScheduleWorkbookAbsenceRequest,
  type ScheduleWorkbookCommand,
  type ScheduleWorkbookPreview,
} from "@/lib/escalas/workbook/schedule-workbook-contracts";
import type { TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { controlClass } from "../controls";
import workbookStyles from "./workbook-import.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import formStyles from "@/components/ui/field.module.css";
import textStyles from "../styles/text.module.css";
import flow from "./import-flow.module.css";
import importLayout from "./import-layout.module.css";
import {
  absenceConfirmation,
  absenceDefaults,
  absenceKey,
  focusWorkbookHeading,
  WorkbookAbsenceReview,
  type AbsenceDraft,
} from "./schedule-workbook-absence-review";
import { emptyWorkbookFields, workbookFailureMessage, type AbsenceReview, type ImportError, type WorkbookFields } from "./schedule-workbook-model";
import { WorkbookError, WorkbookRosterNotices } from "./schedule-workbook-notices";
import { WorkbookPartialChoice } from "./schedule-workbook-partial";
import { renderWorkbookPreview } from "./schedule-workbook-preview";
import { WorkbookApplied } from "./schedule-workbook-applied";
import { Button } from "@/components/ui/button";

export { WorkbookError, WorkbookMarkingNotice, WorkbookPreviewPeriod, WorkbookPublicationNotice } from "./schedule-workbook-notices";

export type ScheduleWorkbookImportProps = {
  workspace: Pick<EscalaWorkspace, "id" | "revision">;
  disabled: boolean;
  onApplied: (saved: EscalaWorkspace) => boolean;
  active?: boolean;
  /** Recebe o que foi aplicado; `undefined` quando outra conferência começa. */
  onImported?: (applied: AppliedWorkbook | undefined) => void;
};

export type AppliedWorkbook = { revision: number; leftOut: string[] };

const optionalDiagnostics = scheduleWorkbookDiagnosticsSchema.optional();
const absenceRequestsSchema = scheduleWorkbookAbsenceRequestSchema.array().min(1);
const REVIEW_DELAY_MS = 450;
const REVIEW_TIMEOUT_MS = 30_000;
const REVIEW_WINDOW_MS = 60_000;
const AUTOMATIC_REVIEW_LIMIT = 8;

export function ScheduleWorkbookImport({ workspace, disabled, onApplied, active = true, onImported }: ScheduleWorkbookImportProps) {
  const id = useId();
  const request = useRef<{ action: "PREVIEW" | "APPLY"; controller: AbortController } | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const focusNextPreview = useRef(false);
  const inputVersion = useRef(0);
  const recentReviews = useRef<number[]>([]);
  const { control, setValue, getValues } = useForm<WorkbookFields>({ defaultValues: emptyWorkbookFields });
  const [file, replaceManualClockLines, clockChangeFrom, removeSavedClocks, partial, confirmed, identityFor, absenceDrafts] = useWatch({
    control,
    name: ["file", "replaceManualClockLines", "clockChangeFrom", "removeSavedClocks", "partial", "confirmed", "identityFor", "absenceDrafts"],
  });
  const [preview, setPreview] = useState<ScheduleWorkbookPreview>();
  const [reviewVersion, setReviewVersion] = useState(0);
  const [reviewPending, setReviewPending] = useState(false);
  const [pending, setPending] = useState<"PREVIEW" | "APPLY">();
  const [error, setError] = useState<ImportError>();
  const [retryUntil, setRetryUntil] = useState<number>();
  const [completed, setCompleted] = useState(false);
  const [leftOut, setLeftOut] = useState<string[]>([]);
  const [absenceReview, setAbsenceReview] = useState<AbsenceReview>();
  const busy = pending !== undefined;
  const applying = pending === "APPLY";
  const waitingForRetry = retryUntil !== undefined;
  const absenceConfirmations = useMemo(
    () =>
      absenceReview?.requests.flatMap(item => {
        const confirmation = absenceConfirmation(item, absenceDrafts[absenceKey(item)] ?? absenceDefaults(item));
        return confirmation ? [confirmation] : [];
      }) ?? [],
    [absenceDrafts, absenceReview],
  );
  const incompleteAbsences = absenceReview !== undefined && absenceConfirmations.length !== absenceReview.requests.length;
  const helpId = `${id}-help`;
  const fileId = `${id}-file`;
  const errorId = `${id}-error`;
  const previewTitleId = `${id}-preview-title`;
  useEffect(
    () => () => {
      const current = request.current;
      request.current = null;
      current?.controller.abort();
    },
    [],
  );
  useEffect(() => {
    if (!active || !preview || !focusNextPreview.current) return;
    focusNextPreview.current = false;
    focusWorkbookHeading(previewHeading.current);
  }, [active, preview]);

  useEffect(() => {
    if (retryUntil === undefined) return;
    const timer = setTimeout(() => setRetryUntil(undefined), Math.max(0, retryUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [retryUntil]);

  const invalidatePreview = useCallback(() => {
    inputVersion.current += 1;
    setReviewVersion(inputVersion.current);
    setReviewPending(true);
    setError(undefined);
  }, []);

  function editAbsence(item: ScheduleWorkbookAbsenceRequest, patch: Partial<AbsenceDraft>) {
    const key = absenceKey(item);
    invalidatePreview();
    const drafts = getValues("absenceDrafts");
    setValue("absenceDrafts", { ...drafts, [key]: { ...(drafts[key] ?? absenceDefaults(item)), ...patch } });
  }

  const run = useCallback(
    async (action: "PREVIEW" | "APPLY", automatic = false) => {
      if (
        !active ||
        disabled ||
        busy ||
        waitingForRetry ||
        request.current ||
        !file ||
        completed ||
        incompleteAbsences ||
        reviewVersion !== inputVersion.current ||
        (action === "APPLY" && (!preview || reviewPending || (preview.newShifts.length && (preview.registersNewShifts === false || !confirmed))))
      )
        return;
      const target = {
        workspaceId: workspace.id,
        expectedRevision: workspace.revision,
        ...(absenceConfirmations.length ? { absenceConfirmations } : {}),
        ...(replaceManualClockLines.length ? { replaceManualClockLines } : {}),
        ...(isDate(clockChangeFrom) ? { clockChangeFrom } : {}),
        ...(removeSavedClocks ? { removeSavedClocks } : {}),
        ...(partial ? { allowPartial: true } : {}),
      };
      const command: ScheduleWorkbookCommand =
        action === "APPLY" && preview
          ? {
              ...target,
              action,
              previewId: preview.previewId,
              confirmNewShifts: confirmed,
              ...(identityFor === preview.previewId && preview.identityChanges?.canConfirm ? { confirmIdentityChanges: true } : {}),
            }
          : { ...target, action: "PREVIEW" };
      const controller = new AbortController();
      const attempt = { action, controller };
      const isCurrent = () => request.current === attempt && !controller.signal.aborted && reviewVersion === inputVersion.current;
      const discardPreview = () => {
        setPreview(undefined);
        setValue("confirmed", false);
        setValue("replaceManualClockLines", []);
      };
      request.current = attempt;
      setError(undefined);
      setPending(action);
      onImported?.(undefined);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      if (action === "PREVIEW") {
        recentReviews.current = [...recentReviews.current.filter(time => Date.now() - time < REVIEW_WINDOW_MS), Date.now()];
        setReviewPending(true);
        timeout = setTimeout(() => {
          if (request.current !== attempt) return;
          if (isCurrent()) setError({ message: "A conferência demorou a responder. O arquivo continua selecionado. Tente novamente.", focusAlert: !automatic });
          request.current = null;
          controller.abort();
          setPending(undefined);
        }, REVIEW_TIMEOUT_MS);
      }
      try {
        const data = new FormData();
        data.set("purpose", "SCHEDULE_XLSX");
        data.set("command", JSON.stringify(command));
        data.set("file", file);
        const response = await fetch("/api/escalas/import", { method: "POST", body: data, signal: controller.signal });
        if (request.current !== attempt || controller.signal.aborted) return;
        if (response.status === 429) {
          const seconds = parseRetryAfterSeconds(response.headers.get("Retry-After")) ?? 60;
          setRetryUntil(Date.now() + seconds * 1000);
          if (isCurrent()) setError({ message: retryAfterInstruction(seconds), focusAlert: !automatic, rateLimited: true });
          return;
        }
        if (!isCurrent()) return;
        const result = await response.json().catch(() => null);
        if (!isCurrent()) return;
        if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
        if (!response.ok) {
          if (action === "APPLY" && response.status === 409 && result?.error?.code === "ESCALA_WORKBOOK_STALE") {
            setReviewPending(true);
            setValue("confirmed", false);
            return;
          }
          // Even a 422 can mean the catalogue or the inputs changed since the preview.
          if (action === "APPLY") discardPreview();
          const diagnostics = scheduleWorkbookDiagnosticsSchema.safeParse(result?.error?.details);
          setError({
            message:
              typeof result?.error?.message === "string" && result.error.message.trim() && response.status < 500
                ? result.error.message
                : workbookFailureMessage(action, response.status),
            diagnostics: diagnostics.success ? diagnostics.data : undefined,
            focusAlert: !automatic,
          });
          return;
        }
        if (action === "PREVIEW") {
          if (result?.absenceRequests !== undefined) {
            const requests = absenceRequestsSchema.safeParse(result.absenceRequests);
            const warnings = optionalDiagnostics.safeParse(result.absenceWarnings);
            const missingPeople = optionalDiagnostics.safeParse(result.missingPeopleWarnings);
            if (!requests.success || !warnings.success || !missingPeople.success) throw new Error("Não foi possível exibir os afastamentos da planilha.");
            focusNextPreview.current = false;
            discardPreview();
            setReviewPending(false);
            setAbsenceReview(previous => {
              const byMarking = new Map((previous?.requests ?? []).map(item => [absenceKey(item), item]));
              for (const item of requests.data) byMarking.set(absenceKey(item), item);
              return { requests: [...byMarking.values()], warnings: warnings.data, missingPeople: missingPeople.data };
            });
            return;
          }
          if (
            !result?.preview?.previewId ||
            !Array.isArray(result.preview.newShifts) ||
            !Array.isArray(result.preview.fixed) ||
            !Array.isArray(result.preview.dateRanges) ||
            !result.preview.dateRanges.length
          ) {
            setError({ message: workbookFailureMessage(action), focusAlert: !automatic });
            return;
          }
          const issues = optionalDiagnostics.safeParse(result.preview.publicationIssues);
          const markings = optionalDiagnostics.safeParse(result.preview.markingWarnings);
          const holidayRests = optionalDiagnostics.safeParse(result.preview.holidayRestWarnings);
          const absences = optionalDiagnostics.safeParse(result.preview.absenceWarnings);
          const missingPeople = optionalDiagnostics.safeParse(result.preview.missingPeopleWarnings);
          const ignored = optionalDiagnostics.safeParse(result.preview.ignoredRows);
          if (!issues.success || !markings.success || !holidayRests.success || !absences.success || !missingPeople.success || !ignored.success) {
            setError({ message: "Não foi possível mostrar os avisos. Tente conferir a planilha novamente.", focusAlert: !automatic });
            return;
          }
          const clockChoices = workbookManualClockChoicesSchema.safeParse(result.preview.manualClockChoices ?? []);
          if (!clockChoices.success) {
            setError({ message: "Não foi possível mostrar as opções de horário. Confira a planilha novamente.", focusAlert: !automatic });
            return;
          }
          const previouslySelected = preview?.manualClockChoices?.filter(item => replaceManualClockLines.includes(item.line)) ?? [];
          const newShiftKeys = (shifts: TurnoClockMarks[]) =>
            shifts
              .map(marks => marks.join(" "))
              .sort()
              .join("|");
          if (
            preview?.registersNewShifts !== result.preview.registersNewShifts ||
            newShiftKeys(preview?.newShifts ?? []) !== newShiftKeys(result.preview.newShifts)
          )
            setValue("confirmed", false);
          setReviewPending(false);
          setPreview({
            ...result.preview,
            publicationIssues: issues.data,
            markingWarnings: markings.data,
            holidayRestWarnings: holidayRests.data,
            absenceWarnings: absences.data,
            missingPeopleWarnings: missingPeople.data,
            ignoredRows: ignored.data,
            manualClockChoices: [...new Map([...previouslySelected, ...clockChoices.data].map(item => [item.line, item])).values()],
          });
        } else if (result?.workspace?.id === workspace.id && result.workspace.revision === workspace.revision + 1) {
          const missing = (preview?.missingPeopleWarnings?.general ?? []).map(item => item.title);
          setLeftOut(missing);
          discardPreview();
          setAbsenceReview(undefined);
          setValue("absenceDrafts", {});
          if (!onApplied(result.workspace)) {
            setError({
              message: `A planilha foi salva na revisão ${result.workspace.revision}, mas esta tela mudou. Abra o rascunho salvo para conferir; não reaplique o arquivo.`,
            });
          } else {
            setCompleted(true);
            onImported?.({ revision: result.workspace.revision, leftOut: missing });
          }
        } else {
          discardPreview();
          setError({ message: workbookFailureMessage(action) });
        }
      } catch {
        if (isCurrent()) {
          if (action === "APPLY") discardPreview();
          setError({ message: workbookFailureMessage(action), focusAlert: !automatic });
        }
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        if (request.current === attempt) {
          request.current = null;
          setPending(undefined);
        }
      }
    },
    [
      absenceConfirmations,
      active,
      busy,
      clockChangeFrom,
      completed,
      confirmed,
      disabled,
      file,
      identityFor,
      incompleteAbsences,
      onApplied,
      onImported,
      preview,
      partial,
      removeSavedClocks,
      replaceManualClockLines,
      reviewPending,
      reviewVersion,
      setValue,
      waitingForRetry,
      workspace.id,
      workspace.revision,
    ],
  );

  useEffect(() => {
    if (!active || !reviewPending || disabled || busy || waitingForRetry || !file || incompleteAbsences || error) return;
    const recent = recentReviews.current.filter(time => Date.now() - time < REVIEW_WINDOW_MS);
    const wait = recent.length >= AUTOMATIC_REVIEW_LIMIT ? recent[recent.length - AUTOMATIC_REVIEW_LIMIT] + REVIEW_WINDOW_MS - Date.now() : 0;
    const timer = setTimeout(() => void run("PREVIEW", true), Math.max(wait, REVIEW_DELAY_MS));
    return () => clearTimeout(timer);
  }, [active, busy, disabled, error, file, incompleteAbsences, reviewPending, run, waitingForRetry]);

  function cancelImport() {
    invalidatePreview();
    setReviewPending(false);
    setValue("file", undefined);
    setValue("partial", false);
    setPreview(undefined);
    setValue("confirmed", false);
    setAbsenceReview(undefined);
    setValue("absenceDrafts", {});
    setValue("replaceManualClockLines", []);
    if (fileInput.current) fileInput.current.value = "";
  }

  const checkButton = (
    <Button type="button" disabled={disabled || busy || waitingForRetry || !file || completed || incompleteAbsences} onClick={() => void run("PREVIEW")}>
      Conferir mudanças
    </Button>
  );

  const step = completed || (preview && !reviewPending) ? 2 : file ? 1 : 0;

  return (
    <details className={workbookStyles.workbookImport} aria-busy={busy} open>
      <summary className={workbookStyles.workbookToggle}>
        <FileSpreadsheet size={20} aria-hidden="true" />
        <span>Importar escala do Excel</span>
        <ChevronDown size={18} aria-hidden="true" className={workbookStyles.workbookChevron} />
      </summary>
      <div className={workbookStyles.workbookBody}>
        <ol className={flow.steps} aria-label="Etapas da importação">
          {["1. Escolher", "2. Conferir", "3. Aplicar"].map((label, index) => (
            <li key={label} aria-current={!completed && index === step ? "step" : undefined} data-done={completed || index < step || undefined}>
              {label}
            </li>
          ))}
        </ol>
        <div>
          <p className={textStyles.muted} id={helpId}>
            Envie o XLSX de folgas baixado aqui. Nada muda antes de você aplicar.
          </p>
          <details>
            <summary className={disclosureStyles.disclosureTrigger}>Como preencher a planilha</summary>
            <ul className={workbookStyles.workbookList}>
              <li>Mantenha a matrícula como texto, inclusive os zeros à esquerda.</li>
              <li>Preencha “Horário proposto” para indicar trabalho com horário.</li>
              <li>Os dias e horários informados substituem as escolhas anteriores nas datas editáveis da planilha.</li>
              <li>FE retira a exceção de folga no feriado; marcar F no feriado exige aprovação.</li>
            </ul>
          </details>
        </div>
        <div className={workbookStyles.workbookFileRow}>
          <div className={formStyles.field}>
            <label className={formStyles.fieldLabel} htmlFor={fileId}>
              Planilha de folgas (.xlsx)
            </label>
            <input
              id={fileId}
              ref={fileInput}
              type="file"
              className={`${controlClass} ${importLayout.nativeFile} ${flow.dropZone}`}
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              aria-invalid={error?.fileProblem || undefined}
              aria-describedby={error?.fileProblem ? `${helpId} ${errorId}` : helpId}
              disabled={disabled || applying}
              onChange={event => {
                const current = request.current;
                if (current?.action === "APPLY") return;
                if (current) {
                  request.current = null;
                  current.controller.abort();
                  setPending(undefined);
                }
                const next = event.target.files?.[0];
                invalidatePreview();
                setPreview(undefined);
                setValue("confirmed", false);
                setCompleted(false);
                setLeftOut([]);
                setAbsenceReview(undefined);
                setValue("absenceDrafts", {});
                setValue("replaceManualClockLines", []);
                setValue("partial", false);
                const fileMessage = !next
                  ? undefined
                  : !next.name.toLowerCase().endsWith(".xlsx")
                    ? "Esse arquivo não é uma planilha XLSX. Selecione a planilha baixada em Escalas."
                    : !next.size
                      ? "A planilha está vazia. Salve a planilha preenchida e selecione o novo arquivo."
                      : next.size > 512 * 1024
                        ? workbookFailureMessage("PREVIEW", 413)
                        : undefined;
                focusNextPreview.current = !fileMessage && Boolean(next);
                setReviewPending(!fileMessage && Boolean(next));
                if (fileMessage) {
                  event.currentTarget.value = "";
                  setValue("file", undefined);
                  setError({ message: fileMessage, fileProblem: true });
                } else {
                  setValue("file", next);
                  setError(undefined);
                }
              }}
            />
          </div>
          {checkButton}
        </div>
        {file && (
          <p className={importLayout.selectedFileName} aria-hidden="true">
            Selecionado: <bdi>{file.name}</bdi>
          </p>
        )}
        {disabled && <p className={textStyles.muted}>Salve ou descarte as mudanças abertas antes de importar.</p>}
        {(pending || (reviewPending && !disabled && !waitingForRetry && !incompleteAbsences && !error)) && (
          <p className={feedbackStyles.feedbackText} role="status">
            {applying ? "Aplicando ao rascunho…" : pending ? "Conferindo a planilha…" : "Aguardando atualização da conferência."}
          </p>
        )}
        {waitingForRetry && !error && (
          <p className={feedbackStyles.feedbackText} role="status">
            Aguardando a liberação da próxima conferência.
          </p>
        )}
        {error && (
          <WorkbookError id={errorId} {...error} message={error.rateLimited && !waitingForRetry ? "Você já pode tentar novamente." : error.message}>
            {error.diagnostics && !error.fileProblem ? (
              <WorkbookPartialChoice
                partial={partial}
                disabled={disabled || busy}
                problemLines={new Set(error.diagnostics.issues.map(issue => issue.line)).size}
                onCancel={cancelImport}
                onPartial={() => {
                  setValue("partial", true);
                  invalidatePreview();
                }}
              />
            ) : null}
          </WorkbookError>
        )}
        {completed && <WorkbookApplied leftOut={leftOut} />}
        {absenceReview && (
          <WorkbookAbsenceReview
            requests={absenceReview.requests}
            drafts={absenceDrafts}
            disabled={disabled || applying}
            reviewed={Boolean(preview) && !reviewPending}
            onChange={editAbsence}
          />
        )}
        {!preview && absenceReview?.missingPeople && <WorkbookRosterNotices missingPeople={absenceReview.missingPeople} />}
        {!preview && absenceReview?.warnings && (
          <details className={disclosureStyles.disclosure}>
            <summary className={disclosureStyles.disclosureTrigger}>Consultar marcações preservadas</summary>
            <WorkbookRosterNotices absences={absenceReview.warnings} />
          </details>
        )}
        {preview &&
          renderWorkbookPreview({
            preview,
            previewTitleId,
            previewHeading,
            reviewPending,
            removeSavedClocks,
            clockChangeFrom,
            replaceManualClockLines,
            confirmed,
            identityFor,
            disabled,
            applying,
            busy,
            waitingForRetry,
            incompleteAbsences,
            invalidatePreview,
            setValue,
            getValues,
            run,
          })}
      </div>
    </details>
  );
}
