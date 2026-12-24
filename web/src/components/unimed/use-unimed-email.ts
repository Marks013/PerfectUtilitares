"use client";

import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { UnimedEmailFeedbackError } from "@/lib/unimed/email-feedback";
import { sendUnimedCoparticipationEmail, type UnimedEmailFailure } from "./unimed-calculation-requests";

export function useUnimedEmail() {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<UnimedEmailFeedbackError | null>(null);
  // A mesma chave se repete até o servidor confirmar o envio para a pessoa, então tentar de novo não envia duas vezes.
  const lastRequest = useRef<{ beneficiaryId: string; idempotencyKey: string } | null>(null);
  const mutation = useMutation({
    mutationFn: sendUnimedCoparticipationEmail,
    onSuccess: sent => {
      // O servidor respondeu: um novo envio é outro pedido e precisa de outra chave.
      lastRequest.current = null;
      setError(
        sent.rejectedRecipients > 0
          ? {
              message: `Envio parcial. O servidor aceitou ${sent.recipients} destinatário(s) e recusou ${sent.rejectedRecipients}. Confira os destinatários antes de iniciar um novo envio.`,
            }
          : null,
      );
      setConfirmed(true);
      setDialogOpen(false);
    },
    onError: failure => {
      setConfirmed(false);
      setError((failure as UnimedEmailFailure).feedback);
    },
  });

  return {
    dialogOpen,
    setDialogOpen,
    confirmed,
    error,
    isSending: mutation.isPending,
    send(beneficiaryId: string) {
      if (mutation.isPending || confirmed) return;
      setError(null);
      if (lastRequest.current?.beneficiaryId !== beneficiaryId) {
        lastRequest.current = { beneficiaryId, idempotencyKey: globalThis.crypto.randomUUID() };
      }
      mutation.mutate(lastRequest.current);
    },
    /** Allows a new send without taking the last outcome off the screen. */
    resetConfirmation() {
      setConfirmed(false);
    },
    /** The form changed: what was said about the previous send no longer applies to it. */
    clearOutcome() {
      setConfirmed(false);
      setError(null);
    },
  };
}
