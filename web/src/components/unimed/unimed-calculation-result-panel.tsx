"use client";

import { FileText } from "lucide-react";
import type { ReactNode } from "react";
import type { UnimedCalculationResult } from "@/lib/unimed/types";
import { ResultMetric } from "./unimed-calculation-fields";
import { formatCompetencyResult, formatMoneyResult } from "./unimed-calculation-utils";
import styles from "./unimed.module.css";

type ResultPanelProps = { result: UnimedCalculationResult | null; isCalculating: boolean; children: ReactNode };

export function UnimedCalculationResultPanel({ result, isCalculating, children }: ResultPanelProps) {
  return (
    <section className={styles.resultPanel} aria-labelledby="unimed-result-title">
      <h2 id="unimed-result-title" className={styles.panelTitle}>
        Resultado financeiro
      </h2>
      <div className={styles.resultContent} aria-live="polite" aria-busy={isCalculating}>
        {result ? (
          <div>
            <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
              <ResultMetric label="Estorno ao funcionário" value={formatMoneyResult(result.employeeFullRefund)} emphasis />
              <ResultMetric label="Estorno à empresa" value={formatMoneyResult(result.companyFullRefund)} emphasis />
            </dl>
            <div className="mt-4 rounded-xl border border-app-border bg-app-surface p-4">
              <p className="text-xs font-black tracking-wide text-app-muted uppercase">Memória do cálculo</p>
              <dl className="mt-3 space-y-2 text-sm">
                <div className="flex justify-between gap-3">
                  <dt className="text-app-muted">
                    Proporcional de {formatCompetencyResult(result.currentCompetency)} ({result.refundDays} dias)
                  </dt>
                  <dd className="shrink-0 font-black whitespace-nowrap text-app-fg">{formatMoneyResult(result.currentCompetencyRefund)}</dd>
                </div>
                {result.cutoffApplied && result.nextCompetency ? (
                  <div className="flex justify-between gap-3">
                    <dt className="text-app-muted">
                      Mensalidade de {formatCompetencyResult(result.nextCompetency)} ({result.nextCompetencyDays} dias)
                    </dt>
                    <dd className="shrink-0 font-black whitespace-nowrap text-app-fg">{formatMoneyResult(result.nextCompetencyRefund)}</dd>
                  </div>
                ) : null}
                <div className="flex justify-between gap-3 border-t border-app-border pt-2">
                  <dt className="font-black text-app-fg">Total estornado em fatura ({result.totalRefundDays} dias)</dt>
                  <dd className="shrink-0 font-black whitespace-nowrap text-app-fg">{formatMoneyResult(result.invoiceRefund)}</dd>
                </div>
              </dl>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3 text-center">
              <div className="rounded-xl border border-app-border bg-app-surface p-3">
                <span className="block text-xl font-black text-app-fg">{result.totalRefundDays}</span>
                <span className="text-xs text-app-muted">dias devolvidos em fatura</span>
              </div>
              <div className="rounded-xl border border-app-border bg-app-surface p-3">
                <span className="block text-xl font-black text-app-fg">{result.contributionMonths}</span>
                <span className="text-xs text-app-muted">meses de contribuição</span>
              </div>
            </div>
            <div className="mt-4 flex items-center gap-2 rounded-xl border border-app-border bg-app-surface px-3 py-2.5 text-xs font-bold text-app-muted">
              <FileText className="size-4 shrink-0 text-app-gold" aria-hidden="true" />
              Documento: {result.documentKind === "RN561" ? "RN561" : result.documentKind === "INACTIVE_TERM" ? "Termo de inativo" : "não aplicável"}
            </div>
          </div>
        ) : (
          <div className={styles.emptyResult}>
            <h3>{isCalculating ? "Calculando exclusão…" : "Aguardando cálculo"}</h3>
            <p>{isCalculating ? "Aguarde a conferência dos valores." : "Preencha os dados para calcular."}</p>
          </div>
        )}
      </div>

      {children}
    </section>
  );
}
