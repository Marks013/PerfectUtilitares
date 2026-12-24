"use client";

import { useMutation } from "@tanstack/react-query";
import { LockKeyhole } from "lucide-react";
import { useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import {
  baseImportData,
  baseSelectionIssues,
  type ImportForm,
  payrollLoanImportData,
  payrollLoanSelectionIssues,
  UploadError,
  uploadImport,
} from "./unimed-import-request";
import type { ConfirmationTarget, ImportState, PayrollLoanResult, PublishResult, RequestState } from "./unimed-import-workspace-model";
import { UnimedImportConfirmation } from "./unimed-import-workspace-confirmation";
import { UnimedImportResult, UnimedImportStatus } from "./unimed-import-workspace-result";
import { UnimedImportCompetency, UnimedImportPayrollLoan, UnimedImportSelectionSummary, UnimedImportSourceFiles } from "./unimed-import-workspace-sections";
import styles from "./unimed.module.css";

const emptyForm: ImportForm = { competency: "", beneficiaryFiles: [], invoiceFiles: [], addressFiles: [], payrollLoanFiles: [] };

/** One of the two imports of the screen: its own request, progress and answer. */
function useImportRequest<Result>(url: string, data: () => FormData, messages: { rejected: string; disconnected: string }, release: () => void) {
  const abort = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState(0);
  const [issues, setIssues] = useState<string[] | null>(null);
  // No variables: the mutation cache never holds the selected files.
  const mutation = useMutation({
    mutationFn: () => {
      abort.current = new AbortController();
      setProgress(0);
      return uploadImport<Result>(url, data(), { signal: abort.current.signal, onProgress: setProgress, ...messages });
    },
    onSettled: release,
  });

  let state: RequestState<Result> = { status: "idle", progress: 0 };
  if (issues) state = { status: "error", progress: 0, messages: issues };
  else if (mutation.isPending) {
    state = progress === 100 ? { status: "processing", progress } : { status: "uploading", progress };
  } else if (mutation.isSuccess) state = { status: "success", progress: 100, result: mutation.data };
  else if (mutation.isError) {
    const reasons = mutation.error instanceof UploadError ? mutation.error.messages : [messages.rejected];
    state = { status: "error", progress: 0, messages: reasons };
  }

  return {
    state,
    busy: mutation.isPending,
    send: () => mutation.mutate(),
    refuse(found: string[]) {
      mutation.reset();
      setIssues(found);
    },
    clear() {
      mutation.reset();
      setIssues(null);
    },
    cancel() {
      abort.current?.abort();
      mutation.reset();
      setIssues(null);
    },
  };
}

function useUnimedImportWorkspaceController() {
  const form = useForm<ImportForm>({ defaultValues: emptyForm });
  const values = useWatch({ control: form.control }) as ImportForm;
  const [confirmationTarget, setConfirmationTarget] = useState<ConfirmationTarget | null>(null);

  function setFiles(name: Exclude<keyof ImportForm, "competency">, files: File[]) {
    form.setValue(name, files);
  }

  const base = useImportRequest<PublishResult>(
    "/api/unimed/imports",
    () => baseImportData(form.getValues()),
    {
      rejected: "Não foi possível validar e publicar esta importação.",
      disconnected: "Falha de conexão durante a importação. Selecione os arquivos novamente.",
    },
    () => {
      setFiles("beneficiaryFiles", []);
      setFiles("invoiceFiles", []);
      setFiles("addressFiles", []);
    },
  );
  const payrollLoan = useImportRequest<PayrollLoanResult>(
    "/api/unimed/imports/payroll-loans",
    () => payrollLoanImportData(form.getValues()),
    {
      rejected: "Não foi possível validar e importar os empréstimos consignados.",
      disconnected: "Falha de conexão durante a importação. Selecione a planilha novamente.",
    },
    () => setFiles("payrollLoanFiles", []),
  );

  const state: ImportState = base.state;
  const baseFiles = [...values.beneficiaryFiles, ...values.invoiceFiles, ...values.addressFiles];
  const selectedBaseSources = [
    values.beneficiaryFiles.length > 0 ? "Beneficiários" : null,
    values.invoiceFiles.length > 0 ? "Faturas" : null,
    values.addressFiles.length > 0 ? "Endereços" : null,
  ].filter(source => source !== null);

  return {
    ...values,
    competencyField: form.register("competency", {
      onChange: () => {
        if (base.state.status === "error") base.clear();
        if (payrollLoan.state.status === "error") payrollLoan.clear();
      },
    }),
    state,
    payrollLoanState: payrollLoan.state,
    isBusy: base.busy || payrollLoan.busy,
    isPayrollLoanBusy: payrollLoan.busy,
    baseFiles,
    baseBytes: baseFiles.reduce((total, file) => total + file.size, 0),
    payrollLoanBytes: values.payrollLoanFiles[0]?.size ?? 0,
    selectedBaseSources,
    setFiles,
    confirmationTarget,
    closeConfirmation: () => setConfirmationTarget(null),
    requestConfirmation(target: ConfirmationTarget) {
      const request = target === "base" ? base : payrollLoan;
      const issues = (target === "base" ? baseSelectionIssues : payrollLoanSelectionIssues)(form.getValues());
      if (issues.length > 0) {
        request.refuse(issues);
        return;
      }
      request.clear();
      setConfirmationTarget(target);
    },
    publish() {
      const request = confirmationTarget === "payrollLoan" ? payrollLoan : base;
      setConfirmationTarget(null);
      request.send();
    },
    reset() {
      base.cancel();
      payrollLoan.cancel();
      form.reset(emptyForm);
      setConfirmationTarget(null);
    },
  };
}

export function UnimedImportWorkspace() {
  const {
    addressFiles,
    baseBytes,
    baseFiles,
    beneficiaryFiles,
    closeConfirmation,
    competency,
    competencyField,
    confirmationTarget,
    invoiceFiles,
    isBusy,
    isPayrollLoanBusy,
    payrollLoanBytes,
    payrollLoanFiles,
    payrollLoanState,
    publish,
    requestConfirmation,
    reset,
    selectedBaseSources,
    setFiles,
    state,
  } = useUnimedImportWorkspaceController();
  const confirmingPayrollLoan = confirmationTarget === "payrollLoan";
  return (
    <div className="space-y-6">
      <header className={styles.managementHeader}>
        <div className={styles.managementActions}>
          <div>
            <h1 className={styles.title}>Importar dados por competência</h1>
            <p className={styles.subtitle}>Cada fonte pode ser atualizada separadamente. A base só fica pronta para uso quando possuir os dados necessários.</p>
          </div>
          <div className="flex items-start gap-3 rounded-2xl border border-app-success-border bg-app-success-soft p-4 lg:max-w-sm">
            <LockKeyhole className="mt-0.5 size-5 shrink-0 text-app-teal" aria-hidden="true" />
            <p className="text-xs leading-5 text-app-fg">
              Originais ficam somente nesta seleção e na requisição ativa. Após resposta, referências locais são liberadas.
            </p>
          </div>
        </div>
      </header>

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="space-y-6">
          <UnimedImportCompetency competencyField={competencyField} disabled={isBusy} />
          <UnimedImportSourceFiles
            addressFiles={addressFiles}
            beneficiaryFiles={beneficiaryFiles}
            invoiceFiles={invoiceFiles}
            isBusy={isBusy}
            setFiles={setFiles}
          />
          <UnimedImportPayrollLoan
            files={payrollLoanFiles}
            isBusy={isBusy}
            isImporting={isPayrollLoanBusy}
            onImport={() => requestConfirmation("payrollLoan")}
            setFiles={setFiles}
            state={payrollLoanState}
          />
        </div>

        <aside className="space-y-5 xl:sticky xl:top-32">
          <UnimedImportSelectionSummary
            addressCount={addressFiles.length}
            beneficiaryCount={beneficiaryFiles.length}
            competency={competency}
            invoiceCount={invoiceFiles.length}
            isBusy={isBusy}
            onImport={() => requestConfirmation("base")}
            onReset={reset}
            totalBytes={baseBytes}
          />
          <UnimedImportStatus state={state} />
        </aside>
      </div>

      {state.status === "success" ? <UnimedImportResult result={state.result} /> : null}

      <UnimedImportConfirmation
        competency={competency}
        fileCount={confirmingPayrollLoan ? payrollLoanFiles.length : baseFiles.length}
        onClose={closeConfirmation}
        onConfirm={publish}
        sources={selectedBaseSources}
        target={confirmationTarget}
        totalBytes={confirmingPayrollLoan ? payrollLoanBytes : baseBytes}
      />
    </div>
  );
}
