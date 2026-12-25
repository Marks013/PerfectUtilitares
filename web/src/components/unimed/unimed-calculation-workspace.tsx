"use client";

import { Calculator, ChevronDown, Loader2, RotateCcw } from "lucide-react";
import { useEffect, useEffectEvent, useState, type MouseEvent as ReactMouseEvent, type SubmitEvent } from "react";
import { DEFAULT_UNIMED_EXCLUSION_REASONS } from "@/lib/unimed/defaults";
import type { UnimedBeneficiary, UnimedPricingContext } from "./unimed-beneficiary-search";
import {
  AUTOMATIC_CALCULATION_DEBOUNCE_MS,
  buildUnimedCalculationRequest,
  mergeOfficialCalculationInput,
  prefillFromBeneficiary,
} from "./unimed-calculation-state-model";
import { UnimedCalculationDocumentSection } from "./unimed-calculation-document-section";
import { UnimedCalculationEmailDialog, UnimedCalculationEmailPanel } from "./unimed-calculation-email";
import { UnimedCalculationFeedback } from "./unimed-calculation-feedback";
import { UnimedCalculationIdentificationSection } from "./unimed-calculation-identification-section";
import { UnimedCalculationMovementSection } from "./unimed-calculation-movement-section";
import { buildUnimedPrintData } from "./unimed-calculation-print-data";
import { UnimedCalculationResultPanel } from "./unimed-calculation-result-panel";
import { validateForm } from "./unimed-calculation-utils";
import { UnimedCalculationValuesSection } from "./unimed-calculation-values-section";
import type { UnimedExclusionReasonOption } from "./unimed-calculation-workspace-model";
import { unimedDocumentFileName } from "./unimed-document-preview";
import { UnimedPrintSummary } from "./unimed-print-summary";
import { useUnimedCalculationRequest } from "./use-unimed-calculation-request";
import { useUnimedCalculationState } from "./use-unimed-calculation-state";
import { useUnimedDocument } from "./use-unimed-document";
import { useUnimedEmail } from "./use-unimed-email";
import styles from "./unimed.module.css";
import { Button } from "@/components/ui/button";

function useUnimedCalculationWorkspaceController({ reasons = DEFAULT_UNIMED_EXCLUSION_REASONS }: { reasons?: readonly UnimedExclusionReasonOption[] }) {
  const calculation = useUnimedCalculationRequest();
  const document = useUnimedDocument();
  const email = useUnimedEmail();
  const state = useUnimedCalculationState({ reasons, calculation, document, email });
  const {
    form,
    getForm,
    setForm,
    setErrors,
    result,
    setResult,
    setPayrollLoans,
    setApiError,
    selectedBeneficiary,
    setSelectedBeneficiary,
    setDataCompetency,
    selectedReason,
    automaticCalculationFingerprint,
    lastAutomaticCalculationFingerprint,
    invalidateCalculation,
    updateForm,
  } = state;
  const documentRequired = selectedReason !== undefined && selectedReason.documentKind !== "NONE";
  const documentReady = Boolean(
    result && selectedBeneficiary && document.generated?.beneficiaryId === selectedBeneficiary.id && document.generated.reasonCode === Number(form.reasonCode),
  );

  function selectBeneficiary(beneficiary: UnimedBeneficiary, pricingContext: UnimedPricingContext, effectiveReferenceDate?: string) {
    invalidateCalculation();
    const { form: next, warnings } = prefillFromBeneficiary(getForm(), beneficiary, pricingContext, selectedBeneficiary, effectiveReferenceDate);
    setSelectedBeneficiary(beneficiary);
    setDataCompetency(pricingContext.dataCompetency ?? null);
    setForm(() => next);
    setErrors({});
    setResult(null);
    setApiError(warnings.length > 0 ? warnings.join(" ") : null);
    email.clearOutcome();
    document.invalidate();
  }

  function updateExclusionDate(value: string) {
    updateForm("exclusionDate", value);
  }

  function clearSelectedBeneficiary() {
    invalidateCalculation();
    setSelectedBeneficiary(null);
    setDataCompetency(null);
    email.clearOutcome();
    document.invalidate();
  }

  async function runCalculation(options?: { silent?: boolean }) {
    const current = getForm();
    const nextErrors = Object.fromEntries(
      Object.entries(validateForm(current)).filter(
        ([field]) => ["reasonCode", "dependents", "exclusionDate", "planEnrollmentDate"].includes(field) || field.startsWith("dependent-"),
      ),
    );
    if (!options?.silent) setErrors(nextErrors);
    setApiError(null);
    email.resetConfirmation();

    if (documentRequired && !selectedBeneficiary) {
      if (!options?.silent) setApiError("Selecione o colaborador na pesquisa para gerar o documento obrigatório.");
      return;
    }
    if (Object.keys(nextErrors).length > 0) return;
    if (!selectedBeneficiary) {
      setApiError("Pesquise e selecione um titular da base vigente.");
      return;
    }

    setPayrollLoans(null);
    document.invalidate();
    await calculation.run(buildUnimedCalculationRequest(current, selectedBeneficiary.id), {
      onSuccess: answer => {
        setForm(latest => mergeOfficialCalculationInput(latest, answer.officialInput));
        setResult(answer.calculation);
        setPayrollLoans(answer.payrollLoans ?? null);
      },
      onError: setApiError,
    });
  }

  const runAutomaticCalculation = useEffectEvent(() => runCalculation({ silent: true }));

  async function calculate(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    lastAutomaticCalculationFingerprint.current = automaticCalculationFingerprint;
    await runCalculation();
  }

  useEffect(() => {
    if (!automaticCalculationFingerprint) return;
    if (lastAutomaticCalculationFingerprint.current === automaticCalculationFingerprint) return;

    const timeout = window.setTimeout(() => {
      lastAutomaticCalculationFingerprint.current = automaticCalculationFingerprint;
      void runAutomaticCalculation();
    }, AUTOMATIC_CALCULATION_DEBOUNCE_MS);

    return () => window.clearTimeout(timeout);
    // The normalized fingerprint contains every calculation input.
  }, [automaticCalculationFingerprint, lastAutomaticCalculationFingerprint]);

  function sendEmail(event: ReactMouseEvent<HTMLButtonElement>) {
    // The dialog closes only when the server accepts the send.
    event.preventDefault();
    if (selectedBeneficiary && result) email.send(selectedBeneficiary.id);
  }

  async function generateDocument() {
    if (!selectedBeneficiary || !result || !selectedReason || selectedReason.documentKind === "NONE" || document.isGenerating) return;
    const current = getForm();
    const manualDependents =
      selectedReason.documentKind === "RN561"
        ? current.dependents
            .filter(dependent => dependent.selected && dependent.source === "MANUAL")
            .map(dependent => ({
              clientId: dependent.id,
              fullName: dependent.name.trim(),
              cpf: dependent.cpf?.replace(/\D/g, "") ?? "",
            }))
        : [];
    const invalid = manualDependents.find(dependent => dependent.cpf.length !== 11);
    if (invalid) {
      setErrors(errors => ({ ...errors, [`dependent-${invalid.clientId}`]: "Informe o CPF do dependente com 11 dígitos para gerar o documento." }));
      document.fail(`Informe o CPF de ${invalid.fullName || "dependente manual"} para gerar o documento.`);
      return;
    }

    await document.generate(
      {
        beneficiaryId: selectedBeneficiary.id,
        dependentIds: current.dependents.filter(dependent => dependent.selected && dependent.source === "OFFICIAL").map(dependent => dependent.id),
        manualDependents,
        reasonCode: Number(current.reasonCode),
        confirmed: true,
      },
      unimedDocumentFileName(selectedReason.documentKind, selectedBeneficiary.fullName),
    );
  }

  return {
    ...state,
    reasons,
    isCalculating: calculation.isPending,
    documentRequired,
    documentReady,
    documentError: document.error,
    documentNotice: document.notice,
    documentProgress: document.progress,
    isGeneratingDocument: document.isGenerating,
    generateDocument,
    openGeneratedDocument: document.open,
    emailDialogOpen: email.dialogOpen,
    setEmailDialogOpen: email.setDialogOpen,
    emailConfirmed: email.confirmed,
    emailError: email.error,
    isSendingEmail: email.isSending,
    sendEmail,
    calculate,
    clearSelectedBeneficiary,
    selectBeneficiary,
    updateExclusionDate,
  };
}

export function UnimedCalculationWorkspace(props: Parameters<typeof useUnimedCalculationWorkspaceController>[0]) {
  const [focusRequest, setFocusRequest] = useState(0);
  const {
    apiError,
    blurDependentMoney,
    blurMoney,
    calculate,
    clearSelectedBeneficiary,
    dataCompetency,
    documentError,
    documentNotice,
    documentProgress,
    documentReady,
    documentRequired,
    emailConfirmed,
    emailDialogOpen,
    emailError,
    errors,
    form,
    formId,
    generateDocument,
    includePayrollLoans,
    isCalculating,
    isGeneratingDocument,
    isSendingEmail,
    openGeneratedDocument,
    payrollLoans,
    reasons,
    resetWorkspace,
    result,
    searchVersion,
    selectBeneficiary,
    selectedBeneficiary,
    selectedReason,
    sendEmail,
    setEmailDialogOpen,
    updateDependent,
    updateExclusionDate,
    updateForm,
    updateHolder,
    updatePayrollLoansPrintPreference,
  } = useUnimedCalculationWorkspaceController(props);
  return (
    <div className={styles.calculation}>
      <h1 className={styles.title}>Cálculo de exclusão</h1>

      <form
        id={formId}
        onSubmit={async event => {
          await calculate(event);
          setFocusRequest(current => current + 1);
        }}
        noValidate
        className={styles.calculationGrid}
      >
        <div className={styles.inputPanel}>
          <UnimedCalculationIdentificationSection
            key={searchVersion}
            form={form}
            errors={errors}
            selectedBeneficiary={selectedBeneficiary}
            selectBeneficiary={selectBeneficiary}
            clearSelectedBeneficiary={clearSelectedBeneficiary}
            updateForm={updateForm}
          />

          <UnimedCalculationMovementSection form={form} errors={errors} reasons={reasons} updateForm={updateForm} updateExclusionDate={updateExclusionDate} />

          <details className={styles.disclosure}>
            <summary>
              Valores e dependentes
              <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
            </summary>
            <UnimedCalculationValuesSection
              form={form}
              errors={errors}
              selectedBeneficiary={selectedBeneficiary}
              isCalculating={isCalculating}
              updateForm={updateForm}
              updateHolder={updateHolder}
              blurMoney={blurMoney}
              updateDependent={updateDependent}
              blurDependentMoney={blurDependentMoney}
            />
          </details>
          <UnimedCalculationFeedback errors={errors} message={apiError ?? documentError} focusRequest={focusRequest} />
          <div className={styles.formActions}>
            <Button variant="plain" type="submit" disabled={isCalculating || isGeneratingDocument} className={styles.primaryAction}>
              {isCalculating ? (
                <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
              ) : (
                <Calculator className="size-4" aria-hidden="true" />
              )}
              {isCalculating ? "Calculando…" : result ? "Recalcular exclusão" : "Calcular exclusão"}
            </Button>
            <Button variant="plain" type="button" onClick={resetWorkspace} disabled={isCalculating} className={styles.secondaryAction}>
              <RotateCcw className="size-4" aria-hidden="true" />
              Limpar formulário
            </Button>
          </div>
        </div>

        <div className={styles.outputPanel}>
          <UnimedCalculationResultPanel result={result} isCalculating={isCalculating}>
            <UnimedCalculationDocumentSection
              available={Boolean(result)}
              hasBeneficiary={Boolean(selectedBeneficiary)}
              isCalculating={isCalculating}
              includePayrollLoans={includePayrollLoans}
              onIncludePayrollLoansChange={updatePayrollLoansPrintPreference}
              required={documentRequired}
              ready={documentReady}
              isGenerating={isGeneratingDocument}
              progress={documentProgress}
              notice={documentNotice}
              onOpen={openGeneratedDocument}
              onGenerate={async () => {
                await generateDocument();
                setFocusRequest(current => current + 1);
              }}
            />
          </UnimedCalculationResultPanel>

          {result ? (
            <UnimedCalculationEmailPanel
              hasBeneficiary={Boolean(selectedBeneficiary)}
              isSending={isSendingEmail}
              confirmed={emailConfirmed}
              dialogOpen={emailDialogOpen}
              error={emailError}
              onRequest={() => setEmailDialogOpen(true)}
            />
          ) : null}
        </div>
      </form>

      <UnimedCalculationEmailDialog
        open={emailDialogOpen}
        onOpenChange={setEmailDialogOpen}
        isSending={isSendingEmail}
        error={emailError}
        canSend={Boolean(selectedBeneficiary && result)}
        onSend={sendEmail}
        employeeName={form.employeeName}
        cpf={form.cpf}
        reason={selectedReason}
        registration={selectedBeneficiary?.registration}
      />

      <UnimedPrintSummary
        data={buildUnimedPrintData({ result, form, selectedBeneficiary, selectedReason, dataCompetency, includePayrollLoans, payrollLoans })}
      />
    </div>
  );
}
