"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { Button } from "@/components/ui/button";

const endpoint = "/api/unimed/email/reconciliacao";
const maxRecipients = 10;
const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" });
const field = "min-h-11 w-full rounded-xl border border-app-border bg-app-input px-3 py-2 text-sm";
const action =
  "inline-flex min-h-11 items-center justify-center rounded-xl bg-app-action-blue px-4 text-sm font-bold text-app-action-text transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50";
type Attempt = { id: string; updatedAt: string; subjectSequence: number | null };

async function readResponse<T>(response: Response): Promise<T> {
  const body = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(body.error?.message ?? "Não foi possível concluir esta ação.");
  return body;
}

const attemptsKey = ["unimed-email-attempts"] as const;
const emptyResult = { eventId: "", deliveredRecipients: "0", rejectedRecipients: "0", confirmed: false };

export function UnimedEmailReconciliation() {
  const id = useId();
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const { register, handleSubmit, control, setValue, getValues, reset } = useForm({ defaultValues: emptyResult });
  const [eventId, confirmed] = useWatch({ control, name: ["eventId", "confirmed"] });

  const list = useQuery({
    queryKey: attemptsKey,
    enabled: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(endpoint, { cache: "no-store", signal });
      return (await readResponse<{ attempts: Attempt[] }>(response)).attempts;
    },
    retry: false,
    // Someone else may settle a send meanwhile: never show the list again without asking.
    gcTime: 0,
  });
  const attempts = list.data ?? null;

  const record = useMutation({
    mutationFn: async (body: { eventId: string; deliveredRecipients: number; rejectedRecipients: number }) => {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, confirmed: true }),
      });
      await readResponse<{ reconciled: true }>(response);
    },
    onMutate: () => {
      setError("");
      setNotice("");
    },
    onSuccess: (_result, { eventId: recorded }) => {
      queryClient.setQueryData<Attempt[]>(attemptsKey, current => (current ?? []).filter(item => item.id !== recorded));
      reset(emptyResult);
      setNotice("Resultado registrado. Nenhum e-mail foi reenviado.");
    },
    onError: failure => setError(clientErrorMessage(failure, "Não foi possível registrar a confirmação.")),
  });
  const loading = list.isFetching || record.isPending;

  async function load() {
    if (loading) return;
    setError("");
    const { data, error: failure } = await list.refetch();
    if (failure) {
      setError(clientErrorMessage(failure, "Não foi possível consultar os envios."));
      return;
    }
    if (!data?.some(attempt => attempt.id === getValues("eventId"))) reset(emptyResult);
    else setValue("confirmed", false);
  }

  const reconcile = handleSubmit(values => {
    if (loading || !values.eventId || !values.confirmed) return;
    const deliveredRecipients = Number(values.deliveredRecipients);
    const rejectedRecipients = Number(values.rejectedRecipients);
    const total = deliveredRecipients + rejectedRecipients;
    if (total < 1 || total > maxRecipients) {
      setError(`Informe de 1 a ${maxRecipients} destinatários conferidos no total.`);
      return;
    }
    record.mutate({ eventId: values.eventId, deliveredRecipients, rejectedRecipients });
  });

  return (
    <section aria-labelledby={`${id}-title`} className="my-5 space-y-4 rounded-2xl border border-app-border bg-app-shell p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id={`${id}-title`} className="text-base font-bold">
            Envios de e-mail a conferir
          </h2>
          <p className="mt-1 text-sm text-app-muted">Consulte a entrega no serviço de e-mail antes de registrar o resultado. Esta ação não envia mensagens.</p>
        </div>
        <Button variant="plain" type="button" className={action} disabled={loading} onClick={() => void load()}>
          {loading ? "Aguarde…" : attempts ? "Atualizar lista" : "Consultar envios"}
        </Button>
      </div>
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm font-semibold text-app-danger-text">
          {error}
        </p>
      )}
      {attempts && attempts.length === 0 && <p className="text-sm">Nenhum envio aguardando conferência.</p>}
      {attempts && attempts.length > 0 && (
        <form className="space-y-3" onSubmit={reconcile}>
          <label className="block space-y-1 text-sm font-semibold">
            <span>Envio a conferir</span>
            <select
              className={field}
              disabled={loading}
              required
              {...register("eventId", {
                onChange: event => {
                  reset({ ...emptyResult, eventId: event.target.value });
                  setError("");
                },
              })}
            >
              <option value="">Selecione pela referência</option>
              {attempts.map(attempt => (
                <option key={attempt.id} value={attempt.id}>
                  {dateTime.format(new Date(attempt.updatedAt))} · {attempt.id}
                  {attempt.subjectSequence ? ` · envio ${attempt.subjectSequence} do dia` : ""}
                </option>
              ))}
            </select>
          </label>
          {eventId && (
            <fieldset key={eventId} disabled={loading} className="space-y-3">
              <legend className="sr-only">Resultado da conferência</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block space-y-1 text-sm font-semibold">
                  <span>Destinatários que receberam</span>
                  <input className={field} type="number" min={0} max={maxRecipients} step={1} required {...register("deliveredRecipients")} />
                </label>
                <label className="block space-y-1 text-sm font-semibold">
                  <span>Destinatários que não receberam</span>
                  <input className={field} type="number" min={0} max={maxRecipients} step={1} required {...register("rejectedRecipients")} />
                </label>
              </div>
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input type="checkbox" required {...register("confirmed")} />
                Conferi o resultado para todos os destinatários.
              </label>
              <Button variant="plain" type="submit" className={action} disabled={!confirmed}>
                Registrar resultado
              </Button>
            </fieldset>
          )}
        </form>
      )}
    </section>
  );
}
