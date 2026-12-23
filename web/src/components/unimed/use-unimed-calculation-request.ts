"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { requestUnimedCalculation } from "./unimed-calculation-requests";
import type { UnimedCalculationApiResponse, UnimedCalculationRequest } from "./unimed-calculation-types";

/** One calculation at a time: a newer one, or `cancel`, makes the previous answer irrelevant. */
export function useUnimedCalculationRequest() {
  const abort = useRef<AbortController | null>(null);
  const mutation = useMutation({
    mutationFn: ({ input, signal }: { input: UnimedCalculationRequest; signal: AbortSignal }) => requestUnimedCalculation(input, signal),
  });

  useEffect(() => () => abort.current?.abort(), []);

  function cancel() {
    abort.current?.abort();
    abort.current = null;
    mutation.reset();
  }

  async function run(
    input: UnimedCalculationRequest,
    { onSuccess, onError }: { onSuccess: (answer: UnimedCalculationApiResponse) => void; onError: (message: string) => void },
  ) {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    try {
      const answer = await mutation.mutateAsync({ input, signal: controller.signal });
      if (!controller.signal.aborted) onSuccess(answer);
    } catch (error) {
      if (!controller.signal.aborted) onError(clientErrorMessage(error, "Não foi possível concluir o cálculo. Tente novamente."));
    }
  }

  return { isPending: mutation.isPending, run, cancel };
}
