"use client";

import { AlertCircle, Archive, CheckCircle2, Loader2 } from "lucide-react";
import type { ImportState, PublishResult } from "./unimed-import-workspace-model";

function SummaryMetric({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl border border-app-border bg-app-surface p-3">
      <span className="block text-2xl font-black tabular-nums text-app-fg">{value.toLocaleString("pt-BR")}</span>
      <span className="mt-1 block text-xs text-app-muted">{label}</span>
    </div>
  );
}

/** Andamento ou recusa da importação das fontes da competência. */
export function UnimedImportStatus({ state }: { state: ImportState }) {
  return (
    <>
      {state.status === "uploading" || state.status === "processing" ? (
        <section className="rounded-(--app-radius-lg) border border-app-border bg-app-card p-5 shadow-[var(--app-shadow)]" aria-live="polite">
          <div className="flex items-center gap-3">
            <Loader2 className="size-5 animate-spin text-app-teal" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-black text-app-fg">{state.status === "uploading" ? "Enviando arquivos" : "Validando e conciliando"}</h2>
              <p className="mt-1 text-xs text-app-muted">
                {state.status === "uploading" ? `${state.progress}% enviado` : "Publicação transacional em andamento."}
              </p>
            </div>
          </div>
          <div
            className="mt-4 h-2 overflow-hidden rounded-full bg-app-surface-strong"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={state.progress}
          >
            <div
              className={`h-full rounded-full bg-app-teal transition-[width] ${state.status === "processing" ? "animate-pulse" : ""}`}
              style={{ width: `${state.progress}%` }}
            />
          </div>
        </section>
      ) : null}

      {state.status === "error" ? (
        <section className="rounded-(--app-radius-lg) border border-app-danger-border bg-app-danger-soft p-5" role="alert">
          <AlertCircle className="size-6 text-app-danger-text" aria-hidden="true" />
          <h2 className="mt-3 font-black text-app-fg">Importação não publicada</h2>
          <ul className="mt-3 list-disc space-y-2 pl-5 text-sm leading-5 text-app-muted">
            {state.messages.map(message => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

export function UnimedImportResult({ result }: { result: PublishResult }) {
  return (
    <section className="rounded-(--app-radius-lg) border border-app-success-border bg-app-card p-5 shadow-[var(--app-shadow)] sm:p-6" aria-live="polite">
      <div className="flex items-start gap-3">
        <CheckCircle2 className="size-8 shrink-0 text-app-lime" aria-hidden="true" />
        <div>
          <h2 className="text-xl font-black text-app-fg">
            {result.idempotent ? "Competência já estava publicada" : result.ready ? "Competência pronta para uso" : "Fontes importadas com sucesso"}
          </h2>
          <p className="mt-1 text-sm text-app-muted">
            {result.ready
              ? "A competência contém todas as fontes necessárias."
              : "A competência foi preservada como incompleta e ainda não substitui a base ativa."}{" "}
            Arquivos originais liberados da memória do formulário.
          </p>
        </div>
      </div>
      {!result.ready && result.missingSources.length > 0 ? (
        <div className="mt-4 rounded-xl border border-app-warning-border bg-app-warning-soft p-4 text-sm text-app-muted">
          <div className="font-black text-app-fg">Fontes ainda necessárias</div>
          <p className="mt-1">{result.missingSources.join(", ")}. Importe cada fonte quando estiver disponível; os dados já enviados foram mantidos.</p>
        </div>
      ) : null}
      <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <SummaryMetric label="beneficiários" value={result.summary.beneficiaries} />
        <SummaryMetric label="itens de fatura" value={result.summary.invoiceItems} />
        <SummaryMetric label="endereços" value={result.summary.addresses} />
        <SummaryMetric label="lojas" value={result.summary.branches} />
        <SummaryMetric label="linhas ignoradas" value={result.summary.skippedRows} />
      </div>
      <div className="mt-4 rounded-xl border border-app-warning-border bg-app-warning-soft p-4">
        <div className="flex items-center gap-2 font-black text-app-fg">
          <Archive className="size-4" aria-hidden="true" />
          Alertas de conciliação
        </div>
        <ul className="mt-2 grid gap-1 text-sm text-app-muted sm:grid-cols-3">
          <li>Faturas sem vínculo: {result.summary.warnings.unmatchedInvoiceItems}</li>
          <li>Dependentes sem vínculo: {result.summary.warnings.unmatchedDependents}</li>
          <li>Planos ambíguos: {result.summary.warnings.ambiguousPlanCodes}</li>
        </ul>
        {(result.summary.warningDetails?.unmatchedInvoiceItems.length ?? 0) > 0 ? (
          <details className="mt-3 text-sm text-app-muted">
            <summary className="cursor-pointer font-bold text-app-fg">Ver faturas sem vínculo</summary>
            <p className="mt-2">
              Estes itens possuem CPF na fatura, mas o CPF não existe na base de beneficiários. O sistema não força associação por nome ou matrícula para evitar
              vínculo incorreto.
            </p>
            <ul className="mt-2 max-h-48 space-y-1 overflow-auto">
              {result.summary.warningDetails?.unmatchedInvoiceItems.map(item => (
                <li key={item.sourceKey}>
                  {item.sourceKey} · {item.branchCode} · {item.beneficiaryName} · {item.itemDescription}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {(result.summary.warningDetails?.unmatchedDependents.length ?? 0) > 0 ? (
          <details className="mt-3 text-sm text-app-muted">
            <summary className="cursor-pointer font-bold text-app-fg">Ver dependentes sem titular seguro</summary>
            <ul className="mt-2 space-y-1">
              {result.summary.warningDetails?.unmatchedDependents.map(item => (
                <li key={item.sourceKey}>
                  {item.branchCode} · {item.fullName} · sem referência de titular na fatura
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {(result.summary.warningDetails?.ambiguousPlanCodes.length ?? 0) > 0 ? (
          <details className="mt-3 text-sm text-app-muted">
            <summary className="cursor-pointer font-bold text-app-fg">Ver planos realmente ambíguos</summary>
            <ul className="mt-2 space-y-1">
              {result.summary.warningDetails?.ambiguousPlanCodes.map(item => (
                <li key={item.sourceKey}>
                  {item.branchCode} · {item.fullName} · {item.planCodes.join(" / ")}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
      <div className="mt-3 rounded-xl border border-app-border bg-app-card p-4 text-sm text-app-muted">
        <div className="font-black text-app-fg">Banco de endereços complementar</div>
        <p className="mt-1">
          {result.summary.information.addressOnlyRows} registros existem somente no banco de endereços e foram ignorados. Eles não criam plano, cobrança ou
          beneficiário. O CPF faz a correlação prioritária; após o vínculo, a matrícula do banco de endereços é usada para facilitar a pesquisa do colaborador.
        </p>
      </div>
    </section>
  );
}
