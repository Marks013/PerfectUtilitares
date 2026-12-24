"use client";

import { useMutation } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { downloadBlob } from "./download";
import { fileKey, type GenerationState, validateGeneration } from "./reajuste-salarial-workspace-model";
import { ReajusteSalarialWorkspaceView } from "./reajuste-salarial-workspace-view";
import { useSalaryRevisionWorkspaceController } from "./salary-revision-workspace";
import { useEventAdjustmentWorkspaceController } from "./event-adjustment-workspace";
import { appendEventSettings, validateEventInputs } from "./event-adjustment-workspace-model";
import { failureMessages, type PdfUpload, uploadForPdf } from "./reajuste-requests";
import { useAbortable } from "./use-abortable";
import { MAX_FILES } from "@/lib/reajuste-salarial/limits";
import type { SalaryAdvancePdfKind, SalaryAdvanceScope } from "@/lib/reajuste-salarial/types";

type Fields = {
  files: File[];
  percentage: string;
  packerPercentage: string;
  salaryScope: SalaryAdvanceScope;
  driverPercentage: string;
  includeEvents: boolean;
  excludeAbsentLatest: boolean;
};

const initialFields: Fields = {
  files: [],
  percentage: "",
  packerPercentage: "",
  salaryScope: "standard",
  driverPercentage: "",
  includeEvents: false,
  excludeAbsentLatest: false,
};

const PDF_FAILED = "Não foi possível gerar o PDF.";

type Generation = { kind: SalaryAdvancePdfKind; data: FormData; signal: AbortSignal };

export function useSalaryAdvanceWorkspaceController() {
  const inputRef = useRef<HTMLInputElement>(null);
  const { control, getValues, setValue } = useForm<Fields>({ defaultValues: initialFields });
  const [files, percentage, packerPercentage, salaryScope, driverPercentage, includeEvents, excludeAbsentLatest] = useWatch({
    control,
    name: ["files", "percentage", "packerPercentage", "salaryScope", "driverPercentage", "includeEvents", "excludeAbsentLatest"],
  });
  const [calculatorResetVersion, setCalculatorResetVersion] = useState(0);
  const [fileSelectionError, setFileSelectionError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [upload, setUpload] = useState({ progress: 0, sent: false });
  const eventModel = useEventAdjustmentWorkspaceController({ files, salaryScope, excludeAbsentLatest });
  const request = useAbortable();
  const report = useMutation({
    mutationFn: ({ kind, data, signal }: Generation) => {
      const options: PdfUpload = {
        url: "/api/reajuste-salarial/gerar",
        data,
        signal,
        fallbackName: `antecipacao-salarial-${kind === "summary" ? "resumo-consolidado" : "detalhado"}.pdf`,
        messages: { missing: PDF_FAILED, unreadable: PDF_FAILED, offline: "Falha de conexão. Tente novamente." },
        onProgress: progress => setUpload({ progress, sent: false }),
        onSent: () => setUpload({ progress: 100, sent: true }),
      };
      return uploadForPdf(options);
    },
    gcTime: 0,
  });

  const pdfKind = report.variables?.kind ?? "detailed";
  const state: GenerationState =
    problems.length > 0
      ? { status: "error", progress: 0, messages: problems }
      : report.isPending && upload.sent
        ? { status: "processing", progress: 100, pdfKind }
        : report.isPending
          ? { status: "uploading", progress: upload.progress, pdfKind }
          : report.isError
            ? { status: "error", progress: 0, messages: failureMessages(report.error, PDF_FAILED) }
            : report.isSuccess
              ? { status: "success", progress: 100, fileName: report.data.fileName, pdfKind }
              : { status: "idle", progress: 0 };
  const totalBytes = useMemo(() => files.reduce((sum, file) => sum + file.size, 0), [files]);
  const busy = report.isPending || eventModel.busy;
  const canGenerate =
    validateGeneration(files, percentage, packerPercentage, salaryScope, driverPercentage).length === 0 && (!includeEvents || eventModel.canGenerate);

  /** Takes the last report message off the screen and stops a report being built. */
  function clearOutcome() {
    request.abort();
    report.reset();
    setProblems([]);
  }

  /** A choice changed: a report being built no longer matches the screen. */
  function change<K extends keyof Fields>(name: K, value: Fields[K]) {
    if (getValues(name) === value) return;
    if (report.isPending) clearOutcome();
    setValue(name, value as never);
  }

  /** Changes that also alter what the event preview was computed from. */
  function changeDataset(next: Partial<Pick<Fields, "files" | "salaryScope" | "excludeAbsentLatest">>) {
    if (next.files !== undefined) setValue("files", next.files);
    if (next.salaryScope !== undefined) change("salaryScope", next.salaryScope);
    if (next.excludeAbsentLatest !== undefined) change("excludeAbsentLatest", next.excludeAbsentLatest);
    eventModel.datasetChanged(next.files ?? getValues("files"));
  }

  function reset() {
    clearOutcome();
    for (const [name, value] of Object.entries(initialFields)) setValue(name as keyof Fields, value as never);
    if (inputRef.current) inputRef.current.value = "";
    setCalculatorResetVersion(current => current + 1);
    setFileSelectionError(null);
    eventModel.reset();
  }

  function removeFile(key: string) {
    clearOutcome();
    setFileSelectionError(null);
    changeDataset({ files: getValues("files").filter(file => fileKey(file) !== key) });
  }

  function mergeIncoming(incoming: File[]) {
    const merged = new Map(getValues("files").map(file => [fileKey(file), file]));
    for (const file of incoming) merged.set(fileKey(file), file);
    if (merged.size > MAX_FILES) {
      setFileSelectionError(
        `Seleção não adicionada: o limite é de ${MAX_FILES} bases. Remova uma base antes de incluir outra; os arquivos e a apuração anteriores foram preservados.`,
      );
      return;
    }
    clearOutcome();
    setFileSelectionError(null);
    changeDataset({ files: [...merged.values()] });
  }

  function generate(kind: SalaryAdvancePdfKind = "detailed") {
    if (busy) return;
    const values = getValues();
    const messages = validateGeneration(values.files, values.percentage, values.packerPercentage, values.salaryScope, values.driverPercentage);
    if (values.includeEvents) {
      messages.push(...validateEventInputs(values.files, eventModel.settings, eventModel.overrides));
      if (!eventModel.canGenerate) messages.push("Apure os eventos sem pendências e configure pelo menos um novo valor antes de gerar os relatórios.");
    }
    clearOutcome();
    if (messages.length > 0) {
      setProblems(messages);
      return;
    }

    const data = new FormData();
    for (const file of values.files) data.append("files", file, file.name);
    data.set("percentage", values.percentage.trim());
    data.set("packerPercentage", values.packerPercentage.trim());
    data.set("reportType", kind);
    data.set("salaryScope", values.salaryScope);
    data.set("excludeAbsentLatest", String(values.excludeAbsentLatest));
    if (values.salaryScope === "drivers-forklift") data.set("driverPercentage", values.driverPercentage.trim());
    if (values.includeEvents) {
      data.set("includeEvents", "true");
      appendEventSettings(data, eventModel.settings, eventModel.overrides);
    }
    setUpload({ progress: 0, sent: false });
    const signal = request.start();
    report.mutate(
      { kind, data, signal },
      {
        onSuccess: ({ blob, fileName }) => {
          if (!signal.aborted) downloadBlob(blob, fileName);
        },
      },
    );
  }

  return {
    busy,
    canGenerate,
    eventModel,
    includeEvents,
    setIncludeEvents: (value: boolean) => {
      if (!value) eventModel.cancel();
      change("includeEvents", value);
    },
    excludeAbsentLatest,
    setExcludeAbsentLatest: (value: boolean) => changeDataset({ excludeAbsentLatest: value }),
    fileSelectionError,
    files,
    generate,
    inputRef,
    mergeIncoming,
    percentage,
    packerPercentage,
    salaryScope,
    setSalaryScope: (value: SalaryAdvanceScope) => changeDataset({ salaryScope: value }),
    driverPercentage,
    setDriverPercentage: (value: string) => change("driverPercentage", value),
    calculatorResetVersion,
    removeFile,
    reset,
    setPercentage: (value: string) => change("percentage", value),
    setPackerPercentage: (value: string) => change("packerPercentage", value),
    state,
    totalBytes,
    /** Leaving the advance tab: nothing keeps running out of sight. */
    suspend: () => {
      if (report.isPending) clearOutcome();
      eventModel.cancel();
    },
  };
}

export function ReajusteSalarialWorkspace() {
  const [mode, setMode] = useState<"advance" | "revision">("advance");
  const advanceModel = useSalaryAdvanceWorkspaceController();
  return (
    <ReajusteSalarialWorkspaceView
      advanceModel={advanceModel}
      mode={mode}
      onModeChange={next => {
        if (next !== "advance") advanceModel.suspend();
        setMode(next);
      }}
      revisionModel={useSalaryRevisionWorkspaceController()}
    />
  );
}
