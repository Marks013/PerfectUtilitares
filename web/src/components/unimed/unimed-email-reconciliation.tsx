"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { type FormEvent, useId, useRef, useState } from "react";

const endpoint = "/api/unimed/email/reconciliacao";
const maxRecipients = 10;
const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" });
const field = "min-h-11 w-full rounded-xl border border-[color:var(--app-border)] bg-[color:var(--app-input)] px-3 py-2 text-sm";
const action = "inline-flex min-h-11 items-center justify-center rounded-xl bg-[color:var(--app-action-blue)] px-4 text-sm font-bold text-[color:var(--app-action-text)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50";
type Attempt = { id: string; updatedAt: string; subjectSequence: number | null };

async function readResponse<T>(response: Response): Promise<T> {
  const body = await response.json() as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(body.error?.message ?? "Não foi possível concluir esta ação.");
  return body;
}

export function UnimedEmailReconciliation() {
  const id = useId();
  const busy = useRef(false);
  const [attempts, setAttempts] = useState<Attempt[] | null>(null);
  const [eventId, setEventId] = useState("");
  const [loading, setLoading] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function load() {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    setError("");
    try {
      const response = await fetch(endpoint, { cache: "no-store" });
      const next = (await readResponse<{ attempts: Attempt[] }>(response)).attempts;
      setAttempts(next);
      setEventId(next.some(attempt => attempt.id === eventId) ? eventId : "");
      setConfirmed(false);
    } catch (failure) {
      setError(clientErrorMessage(failure, "Não foi possível consultar os envios."));
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  async function reconcile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current || !eventId || !confirmed) return;
    const form = new FormData(event.currentTarget);
    const deliveredRecipients = Number(form.get("deliveredRecipients"));
    const rejectedRecipients = Number(form.get("rejectedRecipients"));
    const total = deliveredRecipients + rejectedRecipients;
    if (total < 1 || total > maxRecipients) {
      setError(`Informe de 1 a ${maxRecipients} destinatários conferidos no total.`);
      return;
    }
    busy.current = true;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId, deliveredRecipients, rejectedRecipients, confirmed: true }),
      });
      await readResponse<{ reconciled: true }>(response);
      setAttempts(current => (current ?? []).filter(item => item.id !== eventId));
      setEventId("");
      setConfirmed(false);
      setNotice("Resultado registrado. Nenhum e-mail foi reenviado.");
    } catch (failure) {
      setError(clientErrorMessage(failure, "Não foi possível registrar a confirmação."));
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} className="my-5 space-y-4 rounded-2xl border border-[color:var(--app-border)] bg-[color:var(--app-shell)] p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id={`${id}-title`} className="text-base font-bold">Envios de e-mail a conferir</h2>
          <p className="mt-1 text-sm text-[color:var(--app-muted)]">Consulte a entrega no serviço de e-mail antes de registrar o resultado. Esta ação não envia mensagens.</p>
        </div>
        <button type="button" className={action} disabled={loading} onClick={() => void load()}>
          {loading ? "Aguarde…" : attempts ? "Atualizar lista" : "Consultar envios"}
        </button>
      </div>
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {error && <p role="alert" className="text-sm font-semibold text-[color:var(--app-danger-text)]">{error}</p>}
      {attempts && attempts.length === 0 && <p className="text-sm">Nenhum envio aguardando conferência.</p>}
      {attempts && attempts.length > 0 && (
        <form className="space-y-3" onSubmit={reconcile}>
          <label className="block space-y-1 text-sm font-semibold">
            <span>Envio a conferir</span>
            <select className={field} value={eventId} disabled={loading} required onChange={event => { setEventId(event.target.value); setConfirmed(false); setError(""); }}>
              <option value="">Selecione pela referência</option>
              {attempts.map(attempt => (
                <option key={attempt.id} value={attempt.id}>
                  {dateTime.format(new Date(attempt.updatedAt))} · {attempt.id}{attempt.subjectSequence ? ` · envio ${attempt.subjectSequence} do dia` : ""}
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
                  <input className={field} name="deliveredRecipients" type="number" min={0} max={maxRecipients} step={1} defaultValue={0} required />
                </label>
                <label className="block space-y-1 text-sm font-semibold">
                  <span>Destinatários que não receberam</span>
                  <input className={field} name="rejectedRecipients" type="number" min={0} max={maxRecipients} step={1} defaultValue={0} required />
                </label>
              </div>
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} required />
                Conferi o resultado para todos os destinatários.
              </label>
              <button type="submit" className={action} disabled={!confirmed}>Registrar resultado</button>
            </fieldset>
          )}
        </form>
      )}
    </section>
  );
}
