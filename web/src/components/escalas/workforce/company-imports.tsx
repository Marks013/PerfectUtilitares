"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { absencePropagationNotice } from "../absences/absence-propagation-notice";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { controlClass, Field } from "../controls";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import importLayout from "../imports/import-layout.module.css";
import { ImportDiagnostics } from "../imports/import-diagnostics";
import {
  applyWorkforceImport,
  previewWorkforceImport,
  WorkforceImportFeedbackError,
  WorkforceRequestFeedbackError,
  type WorkforceImportPreview,
  type WorkforceImportPurpose,
  type WorkforceEmployeeDetails,
} from "./workforce-panel-client";
import { emptyImport, employeeDetailsKey, type ImportFields, type ImportReview, reportHint } from "./company-import-model";
import { CompanyImportConfirmation } from "./company-import-confirmation";
import { CompanyImportPreview } from "./company-import-preview";
import { Button } from "@/components/ui/button";

type CompanyImportProps = {
  purpose: WorkforceImportPurpose;
  onBusyChange?: (busy: boolean) => void;
};

export function EscalaCompanyImports(props: CompanyImportProps) {
  const access = useEscalaClientAccess();
  return isEscalaAdministrator(access) && canDisplayEscalaAction(access, "import.manage") ? <CompanyImportForm {...props} /> : null;
}

type ImportRequest = { label: string; fallback: string; operation: () => Promise<unknown> };

function CompanyImportForm({ purpose, onBusyChange }: CompanyImportProps) {
  const { control, setValue, getValues, handleSubmit } = useForm<ImportFields>({ defaultValues: emptyImport });
  const [file, typedCompanyCode, corrections, employeeDetails, confirmed, confirmedRemovals, dismissalDays] = useWatch({
    control,
    name: ["file", "typedCompanyCode", "corrections", "employeeDetails", "confirmed", "confirmedRemovals", "dismissalDays"],
  });
  const [review, setReview] = useState<ImportReview>();
  const [detailRows, setDetailRows] = useState<NonNullable<WorkforceImportPreview["missingEmployeeDetails"]>>([]);
  const [needsReview, setNeedsReview] = useState(false);
  const [notice, setNotice] = useState("");
  const request = useMutation<unknown, Error, ImportRequest>({
    gcTime: 0,
    mutationFn: async ({ operation, fallback }) => {
      try {
        return await operation();
      } catch (cause) {
        throw cause instanceof WorkforceRequestFeedbackError ? cause : new Error(fallback);
      }
    },
  });
  const sending = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const reviewSequence = useRef(0);
  const busy = request.isPending ? request.variables.label : "";
  const error = request.error;
  const disabled = Boolean(busy);
  useEffect(
    () => () => {
      lifetime.current?.abort();
      lifetime.current = null;
    },
    [],
  );
  useEffect(() => {
    onBusyChange?.(disabled);
  }, [disabled, onBusyChange]);
  useEffect(() => {
    if (error) (errorRef.current?.querySelector<HTMLElement>("[data-import-blockers]") ?? errorRef.current)?.focus();
  }, [error]);
  const run = async <T,>(label: string, fallback: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
    if (sending.current) return undefined;
    lifetime.current ??= new AbortController();
    const { signal } = lifetime.current;
    sending.current = true;
    setNotice("");
    try {
      const result = await request.mutateAsync({ label, fallback, operation: () => operation(signal) });
      return signal.aborted ? undefined : (result as T);
    } catch {
      return undefined; // The refusal stays in the mutation, shown above the form.
    } finally {
      sending.current = false;
    }
  };
  const submitted = Object.entries(corrections).flatMap(([line, registration]) =>
    registration.trim() ? [{ line: Number(line), registration: registration.trim() }] : [],
  );
  const submittedDetails = Object.values(employeeDetails).filter(detail => detail.sex || detail.activeFrom);
  const sourceCompanyCode = purpose === "EMPLOYEES" ? typedCompanyCode.trim() || undefined : undefined;
  const matchedReview =
    review?.file === file &&
    review?.purpose === purpose &&
    review.sourceCompanyCode === sourceCompanyCode &&
    JSON.stringify(review.corrections) === JSON.stringify(submitted)
      ? review
      : undefined;
  const currentReview =
    !needsReview && matchedReview && JSON.stringify(matchedReview.employeeDetails) === JSON.stringify(submittedDetails) ? matchedReview : undefined;
  const missingDetails = matchedReview?.preview.missingEmployeeDetails ?? [];
  const missingJourneyCodes = matchedReview?.preview.missingJourneyCodes ?? [];
  const detailsForReview = matchedReview ? detailRows : [];
  const requiresRemovals = Boolean(currentReview?.preview.requiresRemovalConfirmation);
  const hasRemovalImpact = !requiresRemovals || Boolean(currentReview?.preview.impactByBranch?.length);
  const missingRegistrations = Boolean(currentReview?.preview.missingRegistrations?.some(row => !row.resolved));
  const canApply = Boolean(
    currentReview?.preview.canApply &&
      currentReview.preview.changed &&
      hasRemovalImpact &&
      !missingDetails.length &&
      !missingRegistrations &&
      !missingJourneyCodes.length,
  );
  useEffect(() => {
    if (review) (previewRef.current?.querySelector<HTMLElement>("[aria-invalid='true'], [data-import-blockers]") ?? previewRef.current)?.focus();
  }, [review]);

  function resetConfirmations() {
    setValue("confirmed", false);
    setValue("confirmedRemovals", false);
    setValue("dismissalDays", {});
  }
  function resetDetails() {
    setValue("employeeDetails", {});
    setDetailRows([]);
  }
  function reset() {
    setReview(undefined);
    setValue("corrections", {});
    resetDetails();
    resetConfirmations();
    setNeedsReview(false);
    request.reset();
    setNotice("");
  }
  function cancelPreview() {
    if (fileInput.current) {
      fileInput.current.value = "";
      fileInput.current.focus();
    }
    setValue("file", undefined);
    reset();
  }
  function updateDetails(row: Pick<WorkforceEmployeeDetails, "branchCode" | "registration">, change: Pick<WorkforceEmployeeDetails, "activeFrom" | "sex">) {
    const { branchCode, registration } = row;
    const key = employeeDetailsKey(row);
    const previous = getValues("employeeDetails");
    setValue("employeeDetails", { ...previous, [key]: { ...(previous[key] ?? { branchCode, registration }), ...change } });
    resetConfirmations();
  }

  function correctRegistration(line: number, registration: string) {
    setValue("corrections", { ...getValues("corrections"), [line]: registration });
    resetDetails();
    resetConfirmations();
  }

  async function preview() {
    if (disabled || !file) return;
    resetConfirmations();
    setNeedsReview(true);
    const result = await run(
      "Conferindo arquivo da empresa…",
      "Não foi possível conferir o arquivo. Tente novamente. Nenhuma alteração foi solicitada.",
      signal => previewWorkforceImport(file, purpose, submitted, signal, { sourceCompanyCode, employeeDetails: submittedDetails }),
    );
    if (result) {
      reviewSequence.current += 1;
      setReview({
        sequence: reviewSequence.current,
        file,
        purpose,
        corrections: submitted,
        employeeDetails: submittedDetails,
        sourceCompanyCode,
        preview: result,
      });
      setDetailRows(previous => {
        const known = new Set(previous.map(employeeDetailsKey));
        return [...previous, ...(result.missingEmployeeDetails ?? []).filter(row => !known.has(employeeDetailsKey(row)))];
      });
      setNeedsReview(false);
    }
  }

  async function apply() {
    if (disabled || !confirmed || !canApply || !currentReview || (requiresRemovals && !confirmedRemovals)) return;
    const { file, purpose, corrections, preview, sourceCompanyCode, employeeDetails } = currentReview;
    const chosenDismissalDays = dismissalDays;
    resetConfirmations();
    setReview(undefined);
    const result = await run(
      "Aplicando importação da empresa…",
      "Não foi possível confirmar se a importação foi salva. Atualize a base para conferir antes de tentar novamente.",
      signal =>
        applyWorkforceImport(file, purpose, corrections, preview, signal, {
          sourceCompanyCode,
          employeeDetails,
          confirmRemovals: confirmedRemovals,
          dismissals: Object.entries(chosenDismissalDays).map(([registration, lastDay]) => ({ registration, lastDay })),
        }),
    );
    if (!result) return;
    resetDetails();
    setNotice(
      result.changed
        ? `Base de pessoal atualizada. Revisão ${result.revision}.${absencePropagationNotice(result.drafts)}`
        : "Nenhuma alteração na base de pessoal.",
    );
  }

  return (
    <div className={`${layoutStyles.stackSmall} ${importLayout.companyLayout}`} aria-busy={disabled}>
      <p className={textStyles.muted}>
        Envie um relatório da empresa vinculada, com uma ou várias filiais. Confira as filiais na prévia antes de confirmar. Escalas publicadas permanecem
        intactas. Para importar horários e folgas do Excel, abra o rascunho correspondente.
      </p>
      {busy && <p role="status">{busy}</p>}
      {error && (
        <div ref={errorRef} tabIndex={-1} className={feedbackStyles.feedbackFocus}>
          {error instanceof WorkforceImportFeedbackError ? (
            <ImportDiagnostics diagnostics={error.issues} blocking />
          ) : (
            <p role="alert" className={textStyles.errorText}>
              {error.message}
            </p>
          )}
        </div>
      )}
      {notice && (
        <p role="status" className={textStyles.muted}>
          {notice}
        </p>
      )}
      <form className={layoutStyles.stackSmall} onSubmit={handleSubmit(preview)}>
        <div className={`${layoutStyles.formGrid} ${importLayout.companyFields}`}>
          <Field label="Arquivo da base de pessoal" hint={reportHint[purpose]}>
            {(id, a11y) => (
              <>
                <input
                  ref={fileInput}
                  id={id}
                  {...a11y}
                  type="file"
                  className={`${controlClass} ${importLayout.nativeFile}`}
                  accept=".csv"
                  required
                  disabled={disabled}
                  onChange={event => {
                    setValue("file", event.target.files?.[0]);
                    reset();
                  }}
                />
                {file && (
                  <p className={importLayout.selectedFileName} aria-hidden="true">
                    Selecionado: <bdi>{file.name}</bdi>
                  </p>
                )}
              </>
            )}
          </Field>
          {purpose === "EMPLOYEES" && (
            <Field
              label="Código da empresa na origem"
              hint="Informe o código na primeira importação, incluindo os zeros à esquerda. Se a empresa já estiver vinculada, deixe em branco."
            >
              {id => (
                <input
                  id={id}
                  className={controlClass}
                  inputMode="numeric"
                  pattern="[0-9]{1,60}"
                  maxLength={60}
                  value={typedCompanyCode}
                  disabled={disabled}
                  onChange={event => {
                    setValue("typedCompanyCode", event.target.value);
                    resetDetails();
                    resetConfirmations();
                    setNeedsReview(true);
                    request.reset();
                  }}
                />
              )}
            </Field>
          )}
        </div>
        {review && (
          <CompanyImportPreview
            ref={previewRef}
            review={review}
            matchedReview={matchedReview}
            currentReview={currentReview}
            canApply={canApply}
            hasRemovalImpact={hasRemovalImpact}
            missingRegistrations={missingRegistrations}
            disabled={disabled}
            corrections={corrections}
            employeeDetails={employeeDetails}
            detailsForReview={detailsForReview}
            reviewButton={reviewButton}
            onCancel={cancelPreview}
            onCorrection={correctRegistration}
            onDetails={updateDetails}
          />
        )}
        <div className={layoutStyles.actions}>
          <Button ref={reviewButton} type="submit" disabled={disabled || !file}>
            {missingJourneyCodes.length
              ? "Conferir arquivo novamente"
              : detailsForReview.length
                ? "Conferir dados preenchidos"
                : purpose === "EMPLOYEES"
                  ? "Conferir todas as filiais do arquivo"
                  : "Conferir arquivo"}
          </Button>
        </div>
      </form>
      {canApply && (
        <CompanyImportConfirmation
          purpose={purpose}
          currentReview={currentReview}
          requiresRemovals={requiresRemovals}
          disabled={disabled}
          confirmed={confirmed}
          confirmedRemovals={confirmedRemovals}
          dismissalDays={dismissalDays}
          onConfirmed={value => setValue("confirmed", value)}
          onConfirmedRemovals={value => setValue("confirmedRemovals", value)}
          onDismissalDay={(registration, day) => setValue("dismissalDays", { ...getValues("dismissalDays"), [registration]: day })}
          onApply={() => void apply()}
        />
      )}
    </div>
  );
}
