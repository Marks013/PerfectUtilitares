"use client";

import { useMutation } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { SalaryRevisionAnalysis, SalaryRevisionScope } from "@/lib/reajuste-salarial/salary-revision-types";
import { salaryRevisionUsesGeneralPercentage } from "@/lib/reajuste-salarial/salary-revision-matching";
import {
  formatClientCents,
  type SalaryRevisionClientState,
  type SalaryRevisionRuleDraft,
  selectSalaryRevisionCandidates,
  serializeSalaryRevisionRules,
  validateSalaryRevisionFile,
  validateSalaryRevisionGeneration,
  updateSalaryRevisionRule,
} from "./salary-revision-workspace-model";
import { downloadBlob } from "./download";
import { analyzeSalaryRevision, failureMessages, uploadForPdf } from "./reajuste-requests";
import { useAbortable } from "./use-abortable";

type Fields = {
  file: File | null;
  percentage: string;
  adjustmentScope: SalaryRevisionScope;
  rules: SalaryRevisionRuleDraft[];
  search: string;
};

type Generation = { data: FormData; signal: AbortSignal };

export function useSalaryRevisionWorkspaceController() {
  const inputRef = useRef<HTMLInputElement>(null);
  const { control, getValues, setValue } = useForm<Fields>({
    defaultValues: { file: null, percentage: "", adjustmentScope: "all", rules: [], search: "" },
  });
  const [file, percentage, adjustmentScope, rules, search] = useWatch({
    control,
    name: ["file", "percentage", "adjustmentScope", "rules", "search"],
  });
  const [analysis, setAnalysis] = useState<SalaryRevisionAnalysis | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [progress, setProgress] = useState(0);
  const analysisRequest = useAbortable();
  const generationRequest = useAbortable();
  const analyzing = useMutation({ mutationFn: analyzeSalaryRevision, gcTime: 0 });
  const generation = useMutation({
    mutationFn: ({ data, signal }: Generation) =>
      uploadForPdf({
        url: "/api/reajuste-salarial/reajuste/gerar",
        data,
        signal,
        fallbackName: "reajuste-salarial.pdf",
        messages: {
          missing: "Falha no processamento.",
          unreadable: "Falha no processamento. Tente novamente.",
          offline: "Falha de conexão durante a geração.",
        },
        onProgress: setProgress,
        onSent: () => setProgress(99),
      }),
    gcTime: 0,
  });

  const busy = analyzing.isPending || generation.isPending;
  const state: SalaryRevisionClientState = analyzing.isPending
    ? { status: "analyzing" }
    : generation.isPending
      ? { status: "generating", progress }
      : problems.length > 0
        ? { status: "error", messages: problems }
        : analyzing.isError
          ? { status: "error", messages: failureMessages(analyzing.error, "Falha de conexão durante a análise.") }
          : generation.isError
            ? { status: "error", messages: failureMessages(generation.error, "Falha de conexão durante a geração.") }
            : generation.isSuccess
              ? { status: "success", fileName: generation.data.fileName }
              : { status: analysis ? "ready" : "idle" };
  const usesGeneralPercentage = salaryRevisionUsesGeneralPercentage(adjustmentScope, rules);
  const specialCount = useMemo(() => new Set(rules.flatMap(rule => rule.selectedRegistrations)).size, [rules]);

  /** What the screen said about the last attempt no longer applies. */
  function clearOutcome() {
    setProblems([]);
    analyzing.reset();
    generation.reset();
  }

  function setRules(next: SalaryRevisionRuleDraft[]) {
    setValue("rules", next);
    clearOutcome();
  }

  function setFile(next: File | null) {
    analysisRequest.abort();
    generationRequest.abort();
    setValue("file", next);
    setValue("rules", []);
    setAnalysis(null);
    clearOutcome();
  }

  function reset() {
    setFile(null);
    setValue("percentage", "");
    setValue("adjustmentScope", "all");
    setValue("search", "");
    if (inputRef.current) inputRef.current.value = "";
  }

  function analyze() {
    const selected = getValues("file");
    const messages = validateSalaryRevisionFile(selected);
    clearOutcome();
    if (messages.length > 0 || !selected) {
      setProblems(messages);
      return;
    }
    const signal = analysisRequest.start();
    analyzing.mutate(
      { file: selected, signal },
      {
        onSuccess: received => {
          if (signal.aborted) return;
          setAnalysis(received);
          setValue("rules", []);
        },
      },
    );
  }

  function addRule() {
    const current = getValues("rules");
    if (busy || !analysis || current.length >= 20) return;
    setRules([
      ...current,
      {
        id: crypto.randomUUID(),
        name: `Regra especial ${current.length + 1}`,
        minimumSalary: formatClientCents(analysis.minimumSalaryCents).replace(/^R\$\s*/, ""),
        maximumSalary: formatClientCents(analysis.maximumSalaryCents).replace(/^R\$\s*/, ""),
        newSalary: "",
        calculation: "general_percentage",
        percentage: "",
        roleFilter: "",
        selectedRegistrations: [],
      },
    ]);
  }

  function updateRule(id: string, patch: Partial<SalaryRevisionRuleDraft>) {
    if (busy) return;
    setRules(getValues("rules").map(rule => (rule.id === id ? updateSalaryRevisionRule(analysis, rule, patch) : rule)));
  }

  function selectRange(id: string) {
    if (busy || !analysis) return;
    const current = getValues("rules");
    setRules(
      current.map(rule =>
        rule.id === id ? { ...rule, selectedRegistrations: selectSalaryRevisionCandidates(analysis, current, rule, getValues("search")) } : rule,
      ),
    );
  }

  function toggleRegistration(id: string, registration: string) {
    if (busy) return;
    setRules(
      getValues("rules").map(rule => {
        if (rule.id !== id) return rule;
        const selected = new Set(rule.selectedRegistrations);
        if (selected.has(registration)) selected.delete(registration);
        else selected.add(registration);
        return { ...rule, selectedRegistrations: [...selected] };
      }),
    );
  }

  function generate() {
    const values = getValues();
    const messages = validateSalaryRevisionGeneration(values.file, analysis, values.percentage, values.rules, values.adjustmentScope);
    clearOutcome();
    if (messages.length > 0 || !values.file || !analysis) {
      setProblems(messages);
      return;
    }
    const data = new FormData();
    data.set("file", values.file, values.file.name);
    data.set("fileHash", analysis.fileHash);
    data.set("scope", values.adjustmentScope);
    if (salaryRevisionUsesGeneralPercentage(values.adjustmentScope, values.rules)) {
      data.set("percentage", values.percentage.trim());
    }
    data.set("rules", serializeSalaryRevisionRules(values.rules));
    setProgress(0);
    const signal = generationRequest.start();
    generation.mutate(
      { data, signal },
      {
        onSuccess: ({ blob, fileName }) => {
          if (!signal.aborted) downloadBlob(blob, fileName);
        },
      },
    );
  }

  return {
    upload: { inputRef, file, setFile, analyze },
    scope: {
      adjustmentScope,
      setAdjustmentScope: (scope: SalaryRevisionScope) => {
        setValue("adjustmentScope", scope);
        clearOutcome();
      },
      percentage,
      setPercentage: (value: string) => {
        setValue("percentage", value);
        clearOutcome();
      },
      usesGeneralPercentage,
    },
    rules: {
      rules,
      addRule,
      removeRule: (id: string) => {
        if (busy) return;
        setRules(getValues("rules").filter(rule => rule.id !== id));
      },
      updateRule,
      toggleRegistration,
      selectRange,
      search,
      setSearch: (value: string) => setValue("search", value),
      specialCount,
    },
    run: { busy, state, generate, reset },
    analysis,
  };
}
