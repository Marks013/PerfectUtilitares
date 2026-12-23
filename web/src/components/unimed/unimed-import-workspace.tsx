"use client";

import { useMutation } from "@tanstack/react-query";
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
import { UnimedImportWorkspaceView } from "./unimed-import-workspace-view";

const emptyForm: ImportForm = { competency: "", beneficiaryFiles: [], invoiceFiles: [], addressFiles: [], payrollLoanFiles: [] };

/** One of the two imports of the screen: its own request, progress and answer. */
function useImportRequest<Result>(
  url: string,
  data: () => FormData,
  messages: { rejected: string; disconnected: string },
  release: () => void,
) {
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

export function useUnimedImportWorkspaceController() {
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
  ].filter((source) => source !== null);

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
  return <UnimedImportWorkspaceView model={useUnimedImportWorkspaceController()} />;
}
