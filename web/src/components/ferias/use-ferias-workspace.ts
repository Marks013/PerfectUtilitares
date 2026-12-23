"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import {
  type FeriasAnalysis, type FeriasChoice,
  operationErrorMessage, validateVacationFile,
} from "./ferias-contract";
import { FeriasRefusal, requestFerias, type FeriasOperation, type FeriasRequest } from "./ferias-requests";

type Download = { url: string; name: string };
type Fields = { file: File | null; choices: FeriasChoice[] };

const TIMEOUT_MS = 120_000;
const TIMED_OUT = "A operação ultrapassou 2 minutos e foi interrompida com segurança. Nenhum arquivo foi alterado; tente novamente.";

function startDownload({ url, name }: Download) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
}

export function useFeriasWorkspace() {
  const { control, getValues, setValue } = useForm<Fields>({ defaultValues: { file: null, choices: [] } });
  const [file, choices] = useWatch({ control, name: ["file", "choices"] });
  const [analysis, setAnalysis] = useState<FeriasAnalysis | null>(null);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [download, setDownload] = useState<Download | null>(null);
  // The answer is only used while this controller is the current one and was not aborted.
  const current = useRef<AbortController | null>(null);
  // gcTime 0: the spreadsheet sent is not kept around after the call.
  const request = useMutation({ mutationFn: (input: FeriasRequest) => requestFerias(input), gcTime: 0 });
  const busy = request.isPending;
  const phase = !busy ? "idle" : request.variables?.operation === "analisar" ? "analyzing" : "exporting";

  useEffect(() => () => current.current?.abort(), []);
  useEffect(() => {
    if (!download) return;
    // Keep a consumed link alive while the browser starts its download.
    return () => { globalThis.setTimeout(() => URL.revokeObjectURL(download.url), 60_000); };
  }, [download]);

  function invalidate() {
    current.current?.abort();
    current.current = null;
    request.reset();
  }

  function selectFile(next: File | null) {
    invalidate();
    const issue = next ? validateVacationFile(next) : null;
    setValue("file", issue ? null : next);
    setValue("choices", []);
    setError(issue);
    setAnalysis(null);
    setDownload(null);
    setStale(false);
  }

  function choose(row: number, field: "holderId" | "loanIdentity", value: string) {
    invalidate();
    const previous = getValues("choices");
    const choice = { ...previous.find((item) => item.row === row), row, [field]: value || undefined };
    setValue("choices", [...previous.filter((item) => item.row !== row), choice]);
    setStale(true);
    setDownload(null);
    setError(null);
  }

  /** `confirmed` is the analysis just received, before the screen shows it. */
  async function run(operation: FeriasOperation, confirmed?: FeriasAnalysis): Promise<FeriasAnalysis | null> {
    const reviewed = confirmed ?? analysis;
    const outdated = confirmed ? false : stale;
    const selected = getValues("file");
    if (!selected || (operation === "exportar" && (!reviewed?.canExport || outdated))) return null;
    invalidate();
    const controller = new AbortController();
    current.current = controller;
    setError(null);
    setDownload(null);
    if (operation === "analisar") setStale(true);
    const timeout = globalThis.setTimeout(() => {
      controller.abort();
      request.reset();
      setStale(true);
      setError(TIMED_OUT);
    }, TIMEOUT_MS);
    try {
      const answer = await request.mutateAsync({
        operation, file: selected, choices: getValues("choices"),
        revision: reviewed?.revision, signal: controller.signal,
      });
      if (controller.signal.aborted) return null;
      if (answer.operation === "analisar") {
        setAnalysis(answer.analysis);
        setStale(false);
        return answer.analysis;
      }
      if (!reviewed) return null;
      const [year, month] = reviewed.competency.split("-");
      const result = { url: URL.createObjectURL(answer.blob), name: `FERIAS-${month}-${year}-CONFERIDO.xlsx` };
      setDownload(result);
      startDownload(result);
      return reviewed;
    } catch (caught) {
      if (controller.signal.aborted) return null;
      if (caught instanceof FeriasRefusal) {
        setError(caught.message);
        if ([401, 403, 409].includes(caught.status)) setStale(true);
      } else {
        setError(operationErrorMessage(caught, operation));
      }
      return null;
    } finally {
      globalThis.clearTimeout(timeout);
    }
  }

  async function finish() {
    if (!getValues("file") || busy || !analysis) return;
    let confirmed = analysis;
    if (stale || !confirmed.canExport) {
      const refreshed = await run("analisar");
      if (!refreshed) return;
      confirmed = refreshed;
    }
    if (!confirmed.canExport) return;
    await run("exportar", confirmed);
  }

  function cancel() {
    invalidate();
    setError(null);
  }

  return { file, analysis, choices, phase, busy, stale, error, download, selectFile, choose, run, finish, cancel };
}
