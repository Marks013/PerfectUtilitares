export type PendingEmailRequest = { current: { beneficiaryId: string; idempotencyKey: string } | null };

/** A mesma chave se repete até o servidor confirmar o envio para a pessoa, então tentar de novo não envia duas vezes. */
export async function postUnimedEmail(pending: PendingEmailRequest, beneficiaryId: string) {
  const idempotencyKey =
    pending.current?.beneficiaryId === beneficiaryId ? pending.current.idempotencyKey : globalThis.crypto.randomUUID();
  pending.current = { beneficiaryId, idempotencyKey };

  const response = await fetch("/api/unimed/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ beneficiaryId, idempotencyKey, confirmed: true }),
  });
  // Confirmado: um novo envio é outro pedido e precisa de outra chave.
  if (response.ok) pending.current = null;
  return response;
}
