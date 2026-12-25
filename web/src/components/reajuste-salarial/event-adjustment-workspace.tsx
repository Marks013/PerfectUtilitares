"use client";

import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { EventAdjustmentReport } from "@/lib/reajuste-salarial/event-adjustment-types";
import type { SalaryAdvanceScope } from "@/lib/reajuste-salarial/types";
import { appendEventSettings, initialEventSettings, validateEventInputs, type EventSettings, type HistoricOverride } from "./event-adjustment-workspace-model";
import { analyzeSalaryEvents, failureMessages } from "./reajuste-requests";
import { useAbortable } from "./use-abortable";

type Fields = { settings: EventSettings; overrides: HistoricOverride[] };

/** The bases and filters the preview is computed from; they belong to the advance screen. */
export type EventDataset = { files: File[]; salaryScope: SalaryAdvanceScope; excludeAbsentLatest: boolean };

export function useEventAdjustmentWorkspaceController({ files, salaryScope, excludeAbsentLatest }: EventDataset) {
  const { control, getValues, setValue } = useForm<Fields>({
    defaultValues: { settings: { ...initialEventSettings }, overrides: [] },
  });
  const [settings, overrides] = useWatch({ control, name: ["settings", "overrides"] });
  // Restarts the preview's own filters and pages whenever the bases change.
  const [datasetVersion, setDatasetVersion] = useState(0);
  const [report, setReport] = useState<EventAdjustmentReport | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const request = useAbortable();
  const analysis = useMutation({ mutationFn: analyzeSalaryEvents, gcTime: 0 });
  const busy = analysis.isPending;
  const messages = problems.length > 0 ? problems : analysis.isError ? failureMessages(analysis.error, "Falha de conexão. Tente novamente.") : [];
  const status = busy ? "analyzing" : messages.length > 0 ? "error" : "idle";

  /** Stops a pending analysis, leaving the preview as it is. */
  function cancel() {
    request.abort();
    analysis.reset();
  }

  /** What was previewed no longer matches what is configured. */
  function invalidate() {
    cancel();
    setReport(null);
    setProblems([]);
  }

  /** Bases removed from the selection take their historical exceptions with them. */
  function datasetChanged(next: File[]) {
    invalidate();
    setDatasetVersion(current => current + 1);
    setValue(
      "overrides",
      getValues("overrides").filter(row => next.some(file => file.name.replace(/\.xlsx$/i, "") === row.competencyKey)),
    );
  }

  function reset() {
    invalidate();
    setDatasetVersion(current => current + 1);
    setValue("settings", { ...initialEventSettings });
    setValue("overrides", []);
  }

  function analyze() {
    const current = getValues();
    const errors = validateEventInputs(files, current.settings, current.overrides);
    if (errors.length) {
      cancel();
      setProblems(errors);
      return;
    }
    const data = new FormData();
    for (const file of files) data.append("files", file, file.name);
    data.set("salaryScope", salaryScope);
    data.set("excludeAbsentLatest", String(excludeAbsentLatest));
    appendEventSettings(data, current.settings, current.overrides);
    setProblems([]);
    analysis.mutate({ data, signal: request.start() }, { onSuccess: setReport });
  }

  return {
    form: {
      settings,
      overrides,
      updateSetting: (key: keyof EventSettings, value: string) => {
        invalidate();
        setValue("settings", { ...getValues("settings"), [key]: value });
      },
      updateOverride: (competencyKey: string, key: "bonusOldValue" | "sundayOldValue", value: string) => {
        invalidate();
        const current = getValues("overrides");
        const existing = current.find(row => row.competencyKey === competencyKey);
        setValue("overrides", [
          ...current.filter(row => row.competencyKey !== competencyKey),
          { bonusOldValue: "", sundayOldValue: "", ...existing, competencyKey, [key]: value },
        ]);
      },
    },
    preview: { files, report, status, messages, busy, analyze },
    datasetVersion,
    canGenerate: Boolean(report && report.issueCount === 0 && (settings.bonusNewValue.trim() || settings.sundayNewValue.trim())),
    cancel,
    datasetChanged,
    reset,
  };
}
