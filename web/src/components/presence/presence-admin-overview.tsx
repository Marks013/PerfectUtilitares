import { Download, MailCheck, Users } from "lucide-react";
import { useState } from "react";
import type { PresenceEventDetail } from "./presence-admin-model";

const metricClass =
  "min-w-0 rounded-xl bg-[color:var(--app-surface)] px-4 py-3";

export function PresenceAdminOverview({
  detail,
}: {
  detail: PresenceEventDetail;
}) {
  const { analytics } = detail;
  const [exportStatus, setExportStatus] = useState("ALL");
  const deliveryTotal = Object.values(analytics.deliveries).reduce(
    (total, value) => total + (value ?? 0),
    0,
  );
  const delivered = analytics.deliveries.DELIVERED ?? 0;
  const answered = analytics.rsvp.CONFIRMED + analytics.rsvp.DECLINED;

  return (
    <div className="mt-5 border-y border-[color:var(--app-border)] py-4">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className={metricClass}>
          <p className="text-xs text-[color:var(--app-muted)]">Convites aceitos</p>
          <p className="mt-1 text-2xl font-black tabular-nums">
            {detail.guests.length ? `${analytics.rsvp.CONFIRMED} de ${detail.guests.length}` : "—"}
          </p>
          <p className="mt-1 text-xs text-[color:var(--app-muted)]">
            {detail.guests.length
              ? `${analytics.rsvp.PENDING} aguardando · ${analytics.rsvp.DECLINED} ${analytics.rsvp.DECLINED === 1 ? "recusado" : "recusados"}`
              : "Nenhum convidado adicionado"}
          </p>
        </div>
        <div className={metricClass}>
          <p className="text-xs text-[color:var(--app-muted)]">Pessoas confirmadas</p>
          <p className="mt-1 text-2xl font-black tabular-nums">
            {analytics.rsvp.expectedAttendance}
          </p>
          <p className="mt-1 text-xs text-[color:var(--app-muted)]">
            {analytics.rsvp.adultsExpected} {analytics.rsvp.adultsExpected === 1 ? "adulto" : "adultos"} · {analytics.rsvp.childrenExpected} {analytics.rsvp.childrenExpected === 1 ? "criança" : "crianças"}
          </p>
        </div>
        <div className={metricClass}>
          <p className="text-xs text-[color:var(--app-muted)]">Presentes escolhidos</p>
          <p className="mt-1 text-2xl font-black tabular-nums">
            {analytics.gifts.active ? `${analytics.gifts.reserved} de ${analytics.gifts.active}` : "—"}
          </p>
          <p className="mt-1 text-xs text-[color:var(--app-muted)]">
            {analytics.gifts.active ? "Itens da lista com ao menos uma escolha" : "Nenhum presente visível"}
          </p>
        </div>
        <div className={metricClass}>
          <p className="text-xs text-[color:var(--app-muted)]">E-mails entregues</p>
          <p className="mt-1 text-2xl font-black tabular-nums">
            {deliveryTotal ? `${delivered} de ${deliveryTotal}` : "—"}
          </p>
          <p className="mt-1 text-xs text-[color:var(--app-muted)]">
            {deliveryTotal ? "Entregas confirmadas pelo serviço de e-mail" : "Nenhum envio registrado"}
          </p>
        </div>
      </div>

      <div className="mt-5 grid gap-4 lg:grid-cols-[1fr_auto] lg:items-end">
        <div>
          <div className="flex items-center justify-between gap-3 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold">
              <Users className="size-4" aria-hidden="true" /> Respostas recebidas
            </span>
            <span className="tabular-nums">{analytics.responseRate}%</span>
          </div>
          <div
            className="mt-2 h-2 overflow-hidden rounded-full bg-[color:var(--app-surface)]"
            role="progressbar"
            aria-label="Respostas recebidas"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={analytics.responseRate}
          >
            <div
              className="h-full rounded-full bg-[color:var(--app-action-green)] transition-[width] duration-500 motion-reduce:transition-none"
              style={{ width: `${analytics.responseRate}%` }}
            />
          </div>
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[color:var(--app-muted)]">
            <span className="inline-flex items-center gap-1"><MailCheck aria-hidden="true" className="size-3.5" /> {answered ? `${answered} de ${detail.guests.length} ${answered === 1 ? "respondeu" : "responderam"}` : "Nenhuma resposta recebida"}</span>
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 text-sm">
            Respostas no relatório
            <select className="min-h-11 rounded-xl border border-[color:var(--app-border)] bg-[color:var(--app-input)] px-3"
              value={exportStatus} onChange={(event) => setExportStatus(event.target.value)}>
              <option value="ALL">Todos</option>
              <option value="PENDING">Aguardando</option>
              <option value="CONFIRMED">Confirmados</option>
              <option value="DECLINED">Não participarão</option>
            </select>
          </label>
          <a
            href={`/api/admin/presencas/${detail.id}/relatorio?status=${exportStatus}`}
            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-[color:var(--app-border)] bg-[color:var(--app-surface)] px-3 text-sm font-semibold hover:border-[color:var(--app-action-blue)]"
          >
            <Download className="size-4" aria-hidden="true" /> Exportar CSV
          </a>
        </div>
      </div>
    </div>
  );
}
