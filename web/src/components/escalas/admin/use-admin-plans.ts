"use client";

import { useQuery } from "@tanstack/react-query";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { loadWorkspaceIndex } from "../workspace/workspace-index";

/** Planejamentos da empresa, para as telas de administração escolherem filial e mês. */
export function useAdminPlans() {
  const query = useQuery({
    queryKey: ["escalas", "admin-plans"],
    queryFn: async ({ signal }) => (await loadWorkspaceIndex(signal)).workspaces,
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  return {
    plans: query.data,
    error: query.error ? clientErrorMessage(query.error, "Não foi possível carregar os planejamentos.") : "",
    retry: () => void query.refetch(),
  };
}
