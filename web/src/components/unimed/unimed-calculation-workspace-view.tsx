"use client";

import { useState } from "react";
import { ChevronDown } from "lucide-react";
import type { useUnimedCalculationWorkspaceController } from "./unimed-calculation-workspace";
import { UnimedCalculationFeedback } from "./unimed-calculation-feedback";
import { UnimedEmailFeedback } from "./unimed-email-feedback";
import styles from "./unimed.module.css";

type Model = ReturnType<typeof useUnimedCalculationWorkspaceController>;

export function UnimedCalculationWorkspaceView({ model }: { model: Model }) {
  const [focusRequest, setFocusRequest] = useState(0);
  const { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, ArrowRight, Calculator, FileText, Loader2, Mail, Printer, ResultMetric, RotateCcw, UnimedCalculationIdentificationSection, UnimedCalculationMovementSection, UnimedCalculationValuesSection, UnimedPrintSummary, apiError, blurDependentMoney, blurMoney, calculate, clearSelectedBeneficiary, dataCompetency, documentError, documentNotice, documentProgress, documentReady, documentRequired, emailConfirmed, emailDialogOpen, emailError, errors, form, formId, formatCompetencyResult, formatMoneyResult, generateDocument, includePayrollLoans, isCalculating, isGeneratingDocument, isSendingEmail, openGeneratedDocument, payrollLoans, reasons, resetWorkspace, result, selectBeneficiary, selectedBeneficiary, selectedReason, sendEmail, setEmailDialogOpen, updateDependent, updateExclusionDate, updateForm, updateHolder, updatePayrollLoansPrintPreference } = model;
  const documentProgressLabel =
    documentProgress < 15
      ? "Preparando documento"
      : documentProgress < 70
        ? "Convertendo para PDF"
        : documentProgress < 96
          ? "Validando o arquivo"
          : "Finalizando PDF";
  return (
    <div className={styles.calculation}>
      <h1 className={styles.title}>Cálculo de exclusão</h1>

      <form
        id={formId}
        onSubmit={async (event) => {
          await calculate(event);
          setFocusRequest((current) => current + 1);
        }}
        noValidate
        className={styles.calculationGrid}
      >
        <div className={styles.inputPanel}>
          <UnimedCalculationIdentificationSection
            form={form}
            errors={errors}
            selectedBeneficiary={selectedBeneficiary}
            selectBeneficiary={selectBeneficiary}
            clearSelectedBeneficiary={clearSelectedBeneficiary}
            updateForm={updateForm}
          />

          <UnimedCalculationMovementSection
            form={form}
            errors={errors}
            reasons={reasons}
            updateForm={updateForm}
            updateExclusionDate={updateExclusionDate}
          />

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
          <UnimedCalculationFeedback
            errors={errors}
            message={apiError ?? documentError}
            focusRequest={focusRequest}
          />
          <div className={styles.formActions}>
            <button
              type="submit"
              disabled={isCalculating || isGeneratingDocument}
              className={styles.primaryAction}
            >
              {isCalculating ? (
                <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
              ) : (
                <Calculator className="size-4" aria-hidden="true" />
              )}
              {isCalculating ? "Calculando…" : result ? "Recalcular exclusão" : "Calcular exclusão"}
            </button>
            <button type="button" onClick={resetWorkspace} disabled={isCalculating} className={styles.secondaryAction}>
              <RotateCcw className="size-4" aria-hidden="true" />
              Limpar formulário
            </button>
          </div>
        </div>

        <div className={styles.outputPanel}>
          <section className={styles.resultPanel} aria-labelledby="unimed-result-title">
            <h2 id="unimed-result-title" className={styles.panelTitle}>Resultado financeiro</h2>
            <div className={styles.resultContent} aria-live="polite" aria-busy={isCalculating}>
              {result ? (
                <div>
                  <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
                    <ResultMetric
                      label="Estorno ao funcionário"
                      value={formatMoneyResult(result.employeeFullRefund)}
                      emphasis
                    />
                    <ResultMetric
                      label="Estorno à empresa"
                      value={formatMoneyResult(result.companyFullRefund)}
                      emphasis
                    />
                  </dl>
                  <div className="mt-4 rounded-xl border border-[color:var(--app-border)] bg-[color:var(--app-surface)] p-4">
                    <p className="text-xs font-black tracking-wide text-[color:var(--app-muted)] uppercase">
                      Memória do cálculo
                    </p>
                    <dl className="mt-3 space-y-2 text-sm">
                      <div className="flex justify-between gap-3">
                        <dt className="text-[color:var(--app-muted)]">
                          Proporcional de {formatCompetencyResult(result.currentCompetency)} ({result.refundDays} dias)
                        </dt>
                        <dd className="font-black text-[color:var(--app-fg)]">
                          {formatMoneyResult(result.currentCompetencyRefund)}
                        </dd>
                      </div>
                      {result.cutoffApplied && result.nextCompetency ? (
                        <div className="flex justify-between gap-3">
                          <dt className="text-[color:var(--app-muted)]">
                            Mensalidade de {formatCompetencyResult(result.nextCompetency)} ({result.nextCompetencyDays} dias)
                          </dt>
                          <dd className="font-black text-[color:var(--app-fg)]">
                            {formatMoneyResult(result.nextCompetencyRefund)}
                          </dd>
                        </div>
                      ) : null}
                      <div className="flex justify-between gap-3 border-t border-[color:var(--app-border)] pt-2">
                        <dt className="font-black text-[color:var(--app-fg)]">
                          Total estornado em fatura ({result.totalRefundDays} dias)
                        </dt>
                        <dd className="font-black text-[color:var(--app-fg)]">
                          {formatMoneyResult(result.invoiceRefund)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                  <div className="mt-4 grid grid-cols-2 gap-3 text-center">
                    <div className="rounded-xl border border-[color:var(--app-border)] bg-[color:var(--app-surface)] p-3">
                      <span className="block text-xl font-black text-[color:var(--app-fg)]">
                        {result.totalRefundDays}
                      </span>
                      <span className="text-xs text-[color:var(--app-muted)]">
                        dias devolvidos em fatura
                      </span>
                    </div>
                    <div className="rounded-xl border border-[color:var(--app-border)] bg-[color:var(--app-surface)] p-3">
                      <span className="block text-xl font-black text-[color:var(--app-fg)]">
                        {result.contributionMonths}
                      </span>
                      <span className="text-xs text-[color:var(--app-muted)]">
                        meses de contribuição
                      </span>
                    </div>
                  </div>
                  <div className="mt-4 flex items-center gap-2 rounded-xl border border-[color:var(--app-border)] bg-[color:var(--app-surface)] px-3 py-2.5 text-xs font-bold text-[color:var(--app-muted)]">
                    <FileText
                      className="size-4 shrink-0 text-[color:var(--app-gold)]"
                      aria-hidden="true"
                    />
                    Documento:{" "}
                    {result.documentKind === "RN561"
                      ? "RN561"
                      : result.documentKind === "INACTIVE_TERM"
                        ? "Termo de inativo"
                        : "não aplicável"}
                  </div>
                </div>
              ) : (
                <div className={styles.emptyResult}>
                  <h3>{isCalculating ? "Calculando exclusão…" : "Aguardando cálculo"}</h3>
                  <p>{isCalculating ? "Aguarde a conferência dos valores." : "Preencha os dados para calcular."}</p>
                </div>
              )}
            </div>

            <section className={styles.documents} aria-labelledby="unimed-documents-title">
              <h3 id="unimed-documents-title">Documento</h3>
              {result ? (
                <>
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-[color:var(--app-border-strong)] bg-[color:var(--app-surface)] px-4 py-2.5 text-sm font-bold text-[color:var(--app-fg)]">
                    <input
                      type="checkbox"
                      checked={includePayrollLoans}
                      onChange={(event) =>
                        updatePayrollLoansPrintPreference(event.target.checked)
                      }
                      className="size-4 shrink-0 accent-[color:var(--app-teal)]"
                    />
                    <span>Incluir Empréstimo Consignado no PDF</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => window.print()}
                    disabled={!result || isCalculating}
                    className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-[color:var(--app-border-strong)] bg-[color:var(--app-surface)] px-5 py-2.5 text-sm font-black text-[color:var(--app-fg)] transition hover:border-[color:var(--app-gold)] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Printer className="size-4" aria-hidden="true" />
                    Imprimir duas vias
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (documentReady) {
                        openGeneratedDocument();
                        return;
                      }
                      await generateDocument();
                      setFocusRequest((current) => current + 1);
                    }}
                    disabled={
                      !result ||
                      !selectedBeneficiary ||
                      !documentRequired ||
                      isGeneratingDocument
                    }
                    aria-busy={isGeneratingDocument}
                    className="relative inline-flex min-h-11 w-full overflow-hidden rounded-xl border border-[color:var(--app-border-strong)] bg-[color:var(--app-surface)] px-5 py-2.5 text-sm font-black text-[color:var(--app-fg)] transition hover:border-[color:var(--app-teal)] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {isGeneratingDocument ? (
                      <span
                        className="absolute inset-y-0 left-0 bg-[color:var(--app-teal-soft)] transition-[width] duration-500 ease-out"
                        style={{ width: `${documentProgress}%` }}
                        role="progressbar"
                        aria-label="Progresso da geração do documento"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={documentProgress}
                      />
                    ) : null}
                    <span className="relative z-10 inline-flex items-center justify-center gap-2">
                      {isGeneratingDocument ? (
                        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <FileText className="size-4" aria-hidden="true" />
                      )}
                      {isGeneratingDocument
                        ? `${documentProgressLabel} (${Math.max(1, documentProgress)}%)`
                        : documentReady
                          ? "Abrir PDF em nova aba"
                          : "Gerar documento obrigatório"}
                    </span>
                  </button>
                  {documentNotice ? (
                    <p className="text-xs font-semibold leading-5 text-[color:var(--app-muted)]" role="status">
                      {documentNotice}
                    </p>
                  ) : null}
                </>
              ) : <p className={styles.unavailable}>Disponível após o cálculo</p>}
            </section>
          </section>

          {result ? <section className={styles.noticePanel}>
            <div className="flex items-start gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[color:var(--app-surface-strong)] text-[color:var(--app-danger-text)]">
                <Mail className="size-5" aria-hidden="true" />
              </span>
              <div>
                <h2 className="font-black text-[color:var(--app-fg)]">
                  Solicitação de Coparticipação
                </h2>
                <p className="mt-1 text-xs leading-5 text-[color:var(--app-muted)]">
                  Solicite a planilha de coparticipação para a rescisão. Nenhum
                  anexo será incluído automaticamente.
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={!result || !selectedBeneficiary || isSendingEmail || emailConfirmed}
              onClick={() => setEmailDialogOpen(true)}
              className="mt-4 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-[color:var(--app-border-strong)] bg-[color:var(--app-surface)] px-4 py-2.5 text-sm font-black text-[color:var(--app-fg)] transition hover:border-[color:var(--app-coral)] disabled:cursor-not-allowed disabled:opacity-45"
            >
              {emailConfirmed
                ? "Envio registrado"
                : "Confirmar e enviar e-mail"}
              <ArrowRight className="size-4" aria-hidden="true" />
            </button>
            {!result || !selectedBeneficiary ? (
              <p className="mt-2 text-center text-xs text-[color:var(--app-subtle)]">
                {!result
                  ? "Disponível após cálculo concluído."
                  : "Selecione um beneficiário na pesquisa para liberar o envio."}
              </p>
            ) : null}
            {!emailDialogOpen ? <UnimedEmailFeedback sent={emailConfirmed} error={emailError} /> : null}
          </section> : null}
        </div>
      </form>

      <AlertDialog
        open={emailDialogOpen}
        onOpenChange={(open) => {
          // Escape must not free the form for another person mid-send.
          if (!isSendingEmail) setEmailDialogOpen(open);
        }}
      >
        <AlertDialogContent className="border-[color:var(--app-border)] bg-[color:var(--app-card)] text-[color:var(--app-fg)]">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-[color:var(--app-fg)]">
              Confirmar envio do e-mail?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-[color:var(--app-muted)]">
              Esta confirmação solicitará a planilha de coparticipação agora. O
              conteúdo terá nome e CPF, sem documento anexado.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <dl className="mt-4 space-y-3 rounded-xl border border-[color:var(--app-border)] bg-[color:var(--app-surface)] p-4">
            <div>
              <dt className="text-xs font-bold text-[color:var(--app-subtle)] uppercase">
                Colaborador
              </dt>
              <dd className="mt-1 break-words text-sm font-black text-[color:var(--app-fg)]">
                {form.employeeName || "—"}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-bold text-[color:var(--app-subtle)] uppercase">
                CPF
              </dt>
              <dd className="mt-1 text-sm font-black text-[color:var(--app-fg)]">
                {form.cpf || "—"}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-bold text-[color:var(--app-subtle)] uppercase">
                Motivo
              </dt>
              <dd className="mt-1 text-sm font-black text-[color:var(--app-fg)]">
                {selectedReason
                  ? `${selectedReason.code}. ${selectedReason.label}`
                  : "—"}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-bold text-[color:var(--app-subtle)] uppercase">
                Matrícula
              </dt>
              <dd className="mt-1 text-sm font-black text-[color:var(--app-fg)]">
                {selectedBeneficiary?.registration || "—"}
              </dd>
            </div>
          </dl>
          <UnimedEmailFeedback sent={false} error={emailError} />
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={isSendingEmail}
              className="min-h-10 rounded-xl border border-[color:var(--app-border-strong)] bg-[color:var(--app-surface)] px-4 py-2 text-sm font-black text-[color:var(--app-fg)]"
            >
              Voltar
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={sendEmail}
              disabled={isSendingEmail || !selectedBeneficiary || !result}
              className="min-h-10 rounded-xl bg-[color:var(--app-action-blue)] px-4 py-2 text-sm font-black text-[color:var(--app-action-text)]"
            >
              {isSendingEmail ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : null}
              {isSendingEmail ? "Enviando…" : "Confirmar e enviar"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <UnimedPrintSummary
        data={
          result
            ? {
                employeeName: form.employeeName,
                cpf: form.cpf,
                registration: selectedBeneficiary?.registration,
                reasonCode: Number(form.reasonCode),
                reason: selectedReason
                  ? `${selectedReason.code}. ${selectedReason.label}`
                  : "",
                competency: dataCompetency
                  ? `${dataCompetency.year}-${String(
                      dataCompetency.month,
                    ).padStart(2, "0")}`
                  : form.exclusionDate.slice(0, 7),
                exclusionDate: form.exclusionDate,
                planEnrollmentDate: form.planEnrollmentDate,
                billingClosure: form.billingClosure,
                branchCode:
                  selectedBeneficiary?.branch?.name ??
                  selectedBeneficiary?.branch?.code ??
                  null,
                holder: {
                  id: selectedBeneficiary?.id ?? "holder",
                  registration: selectedBeneficiary?.registration ?? null,
                  name: form.employeeName,
                  birthDate: selectedBeneficiary?.birthDate ?? null,
                  age: selectedBeneficiary?.pricing.age ?? null,
                  planCode: selectedBeneficiary?.planCode ?? null,
                  hasFuneral: selectedBeneficiary?.hasAddon ?? false,
                  invoicePlanAmount: form.holder.invoicePlanAmount,
                  payrollPlanAmount: form.holder.payrollPlanAmount,
                  funeralAmount: form.holder.addonAmount,
                },
                dependents: form.dependents.map((dependent) => ({
                  id: dependent.id,
                  selected: dependent.selected,
                  registration: null,
                  name: dependent.name,
                  birthDate: dependent.birthDate,
                  age: dependent.age,
                  planCode: dependent.planCode,
                  hasFuneral: dependent.hasAddon,
                  invoicePlanAmount: dependent.invoicePlanAmount,
                  payrollPlanAmount: null,
                  funeralAmount: dependent.addonAmount,
                })),
                includePayrollLoans,
                payrollLoans,
                result,
              }
            : null
        }
      />
    </div>
  );
}
