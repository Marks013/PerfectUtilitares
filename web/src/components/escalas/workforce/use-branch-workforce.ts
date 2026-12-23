"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { absencePropagationNotice } from "../absences/absence-propagation-notice";
import { changeWorkforce, readWorkforce, type WorkforceChange, type WorkforceMutation } from "./workforce-panel-client";
import type { Mutate } from "./workforce-person-forms";

const describeWorkforceError = (error: unknown) => clientErrorMessage(error, "Não foi possível acessar a base de pessoal.");

/** Base Global da filial: leitura, gravação com a revisão lida e aviso do resultado. */
export function useBranchWorkforce(
  branchCode: string,
  {
    refreshKey,
    onChanged,
    canChangeShift,
    canAddBranchShifts,
  }: {
    refreshKey?: number;
    onChanged?: () => void | Promise<void>;
    canChangeShift?: boolean;
    canAddBranchShifts?: boolean;
  },
) {
  const [notice, setNotice] = useState("");
  const [registeredClock, setRegisteredClock] = useState<WorkforceMutation["catalogEntry"]>();
  const writer = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const seenRefreshKey = useRef(refreshKey);
  const queryClient = useQueryClient();
  const queryKey = ["escalas", "workforce", branchCode];
  // Só recarrega a pedido: a revisão lida é a que autoriza a próxima gravação.
  const base = useQuery({
    queryKey,
    queryFn: ({ signal }) => readWorkforce(branchCode, signal),
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const write = useMutation({
    gcTime: 0,
    mutationFn: ({ command, revision, signal }: { command: WorkforceChange; revision: number; signal: AbortSignal }) =>
      changeWorkforce(branchCode, revision, command, signal),
  });
  const snapshot = base.data;
  const loading = base.isFetching;
  const busy = write.isPending;
  const refreshFailed = base.isError;

  async function refresh() {
    // Clearing a write still in flight would hide its failure.
    if (!writer.current) write.reset();
    await queryClient.cancelQueries({ queryKey, exact: true });
    await base.refetch();
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: A confirmed global import invalidates the visible branch snapshot.
  useEffect(() => {
    if (seenRefreshKey.current === refreshKey) return;
    seenRefreshKey.current = refreshKey;
    void refresh();
  }, [refreshKey]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      writer.current?.abort();
    };
  }, []);

  async function updated(result: WorkforceMutation, action: WorkforceChange["action"]) {
    if (result.catalogEntry && result.clockRegistration) {
      const { code } = result.catalogEntry;
      setRegisteredClock(result.catalogEntry);
      setNotice(
        result.clockRegistration === "CREATED"
          ? `Horário cadastrado com o código ${code}. Ele já pode ser selecionado.`
          : result.clockRegistration === "ADDED_TO_BRANCH"
            ? `O código ${code} já existia e foi disponibilizado para esta filial.`
            : `Este horário já está disponível com o código ${code}. Use esse código na seleção.`,
      );
    } else if (action === "SET_PERSON_SHIFT" && result.changed) {
      setNotice("Horário padrão salvo. Para levá-lo a uma grade já montada, abra o rascunho e confira “Atualizar somente o necessário”.");
    } else {
      setNotice(
        result.changed
          ? `Base de pessoal atualizada. Revisão ${result.revision}.${absencePropagationNotice(result.drafts)}`
          : "Nenhuma alteração na base de pessoal.",
      );
    }
    if (!result.changed) return;
    await refresh();
    if (!mounted.current) return;
    try {
      await onChanged?.();
    } catch {
      if (mounted.current) setNotice("A base foi atualizada. Recarregue o planejamento para conferir o rascunho.");
    }
  }

  const mutate: Mutate = async command => {
    if (
      writer.current ||
      loading ||
      !snapshot ||
      refreshFailed ||
      (command.action === "SET_PERSON_SHIFT" && !canChangeShift) ||
      ((command.action === "ADD_BRANCH_SHIFT" || command.action === "CREATE_BRANCH_SHIFT") && !canAddBranchShifts)
    )
      return false;
    const request = new AbortController();
    writer.current = request;
    setNotice("");
    let result: WorkforceMutation;
    try {
      result = await write.mutateAsync({ command, revision: snapshot.revision, signal: request.signal });
    } catch {
      // A falha fica em write.error e é mostrada pela ficha.
      return false;
    } finally {
      writer.current = null;
    }
    if (request.signal.aborted) return false;
    await updated(result, command.action);
    return true;
  };

  const error =
    base.isError && !base.isFetching
      ? `${describeWorkforceError(base.error)} Use “Atualizar base da filial” para retomar a edição.`
      : write.error
        ? describeWorkforceError(write.error)
        : "";
  const disabled = loading || busy || refreshFailed || !snapshot;
  return { snapshot, loading, busy, error, notice, setNotice, registeredClock, refresh, mutate, disabled };
}
