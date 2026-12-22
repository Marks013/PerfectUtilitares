"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { absencePropagationNotice } from "./absence-propagation-notice";
import { changeWorkforce, readWorkforce, type WorkforceChange, type WorkforceMutation, type WorkforceSnapshot } from "./workforce-panel-client";
import type { Mutate } from "./workforce-person-forms";

type Run = <T>(operation: (signal: AbortSignal) => Promise<T>) => Promise<T | undefined>;
const describeWorkforceError = (error: unknown) => clientErrorMessage(error, "Não foi possível acessar a base de pessoal.");

/** Base Global da filial: leitura, gravação com a revisão lida e aviso do resultado. */
export function useBranchWorkforce(branchCode: string, { refreshKey, onChanged, canChangeShift, canAddBranchShifts }: {
  refreshKey?: number; onChanged?: () => void | Promise<void>; canChangeShift?: boolean; canAddBranchShifts?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<WorkforceSnapshot>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [registeredClock, setRegisteredClock] = useState<WorkforceMutation["catalogEntry"]>();
  const [refreshFailed, setRefreshFailed] = useState(false);
  const reader = useRef<AbortController | null>(null);
  const writer = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    reader.current?.abort();
    const request = new AbortController();
    reader.current = request;
    setLoading(true);
    setError("");
    try {
      const updated = await readWorkforce(branchCode, request.signal);
      if (!request.signal.aborted) { setSnapshot(updated); setRefreshFailed(false); }
    } catch (cause) {
      if (!request.signal.aborted) {
        setRefreshFailed(true);
        setError(`${describeWorkforceError(cause)} Use “Atualizar base da filial” para retomar a edição.`);
      }
    } finally {
      if (reader.current === request && !request.signal.aborted) setLoading(false);
    }
  }, [branchCode]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A confirmed global import invalidates the visible branch snapshot.
  useEffect(() => {
    void refresh();
    return () => reader.current?.abort();
  }, [refresh, refreshKey]);
  useEffect(() => () => writer.current?.abort(), []);

  const run: Run = async operation => {
    if (writer.current || loading) return undefined;
    const request = new AbortController();
    writer.current = request;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await operation(request.signal);
      return request.signal.aborted ? undefined : result;
    } catch (cause) {
      if (!request.signal.aborted) setError(describeWorkforceError(cause));
      return undefined;
    } finally {
      if (writer.current === request && !request.signal.aborted) {
        writer.current = null;
        setBusy(false);
      }
    }
  };

  async function updated(result: WorkforceMutation, action: WorkforceChange["action"]) {
    if (result.catalogEntry && result.clockRegistration) {
      const { code } = result.catalogEntry;
      setRegisteredClock(result.catalogEntry);
      setNotice(result.clockRegistration === "CREATED" ? `Horário cadastrado com o código ${code}. Ele já pode ser selecionado.`
        : result.clockRegistration === "ADDED_TO_BRANCH" ? `O código ${code} já existia e foi disponibilizado para esta filial.`
          : `Este horário já está disponível com o código ${code}. Use esse código na seleção.`);
    } else if (action === "SET_PERSON_SHIFT" && result.changed) {
      setNotice("Horário padrão salvo. Para levá-lo a uma grade já montada, abra o rascunho e confira “Atualizar somente o necessário”.");
    } else {
      setNotice(result.changed ? `Base de pessoal atualizada. Revisão ${result.revision}.${absencePropagationNotice(result.drafts)}` : "Nenhuma alteração na base de pessoal.");
    }
    if (!result.changed) return;
    await refresh();
    if (reader.current?.signal.aborted) return;
    try { await onChanged?.(); }
    catch {
      if (!reader.current?.signal.aborted) setNotice("A base foi atualizada. Recarregue o planejamento para conferir o rascunho.");
    }
  }

  const mutate: Mutate = async command => {
    if (!snapshot || refreshFailed || command.action === "SET_PERSON_SHIFT" && !canChangeShift
      || (command.action === "ADD_BRANCH_SHIFT" || command.action === "CREATE_BRANCH_SHIFT") && !canAddBranchShifts) return false;
    const result = await run(signal => changeWorkforce(branchCode, snapshot.revision, command, signal));
    if (!result) return false;
    await updated(result, command.action);
    return true;
  };

  const disabled = loading || busy || refreshFailed || !snapshot;
  return { snapshot, loading, busy, error, notice, setNotice, registeredClock, refresh, mutate, disabled };
}
