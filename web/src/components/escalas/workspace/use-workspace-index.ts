import { useCallback, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { EscalaRequestError } from "./workspace-feedback-model";
import { loadWorkspaceIndex } from "./workspace-index";
import type { WorkspaceSummary } from "./workspace-summary";

type WorkspaceIndex = { canCreate: boolean; workspaces: WorkspaceSummary[] };
const NO_PLANS: WorkspaceSummary[] = [];
let instances = 0;

/**
 * Lista de planejamentos da tela. Só é lida ao abrir e a pedido; o que a própria tela grava entra direto no cache.
 * `onFirstLoad` avisa o fim da primeira leitura que não foi cancelada, com a falha quando houve.
 */
export function useWorkspaceIndex(onFirstLoad: (failure?: unknown) => void) {
  const queryClient = useQueryClient();
  // Cada acesso remonta a tela. Com chave própria, a lista lida pelo acesso anterior nunca aparece para o novo.
  const [queryKey] = useState(() => ["escalas", "workspaces", ++instances]);
  // Guardado à parte: gravar no cache depois de uma falha apagaria o aviso sem ter relido a lista.
  const [failed, setFailed] = useState(false);
  const loaded = useRef(false);
  const { data, refetch } = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<WorkspaceIndex> => {
      let failure: unknown;
      try {
        const result = await loadWorkspaceIndex(signal);
        setFailed(false);
        return result;
      } catch (cause) {
        failure = cause;
        if (!signal.aborted) {
          if (cause instanceof EscalaRequestError && (cause.status === 401 || cause.status === 403)) {
            queryClient.setQueryData<WorkspaceIndex>(queryKey, { canCreate: false, workspaces: [] });
            window.dispatchEvent(new Event("escalas:unlock-required"));
          } else setFailed(true);
        }
        throw cause;
      } finally {
        if (!signal.aborted && !loaded.current) {
          loaded.current = true;
          onFirstLoad(failure);
        }
      }
    },
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    structuralSharing: false,
  });
  const setWorkspaces = useCallback(
    (next: (previous: WorkspaceSummary[]) => WorkspaceSummary[]) => {
      queryClient.setQueryData<WorkspaceIndex>(queryKey, previous => ({
        canCreate: previous?.canCreate ?? false,
        workspaces: next(previous?.workspaces ?? NO_PLANS),
      }));
    },
    [queryClient, queryKey],
  );
  // Uma releitura cancela a anterior, então uma lista atrasada nunca substitui a mais nova.
  const refreshIndex = useCallback(async () => (await refetch({ throwOnError: true })).data?.workspaces, [refetch]);
  const cancelIndex = useCallback(() => void queryClient.cancelQueries({ queryKey, exact: true }), [queryClient, queryKey]);
  return {
    workspaces: data?.workspaces ?? NO_PLANS,
    canCreate: data?.canCreate ?? false,
    indexFailed: failed,
    setWorkspaces,
    refreshIndex,
    cancelIndex,
  };
}
