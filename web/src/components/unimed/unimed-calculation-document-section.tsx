"use client";

import { FileText, Loader2, Printer } from "lucide-react";
import styles from "./unimed.module.css";
import { Button } from "@/components/ui/button";

type DocumentSectionProps = {
  /** Há um cálculo concluído. */
  available: boolean;
  hasBeneficiary: boolean;
  isCalculating: boolean;
  includePayrollLoans: boolean;
  onIncludePayrollLoansChange: (include: boolean) => void;
  required: boolean;
  ready: boolean;
  isGenerating: boolean;
  progress: number;
  notice: string | null;
  onGenerate: () => Promise<void>;
  onOpen: () => void;
};

export function UnimedCalculationDocumentSection({
  available,
  hasBeneficiary,
  isCalculating,
  includePayrollLoans,
  onIncludePayrollLoansChange,
  required,
  ready,
  isGenerating,
  progress,
  notice,
  onGenerate,
  onOpen,
}: DocumentSectionProps) {
  const progressLabel =
    progress < 15 ? "Preparando documento" : progress < 70 ? "Convertendo para PDF" : progress < 96 ? "Validando o arquivo" : "Finalizando PDF";
  return (
    <section className={styles.documents} aria-labelledby="unimed-documents-title">
      <h3 id="unimed-documents-title">Documento</h3>
      {available ? (
        <>
          <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-app-border-strong bg-app-surface px-4 py-2.5 text-sm font-bold text-app-fg">
            <input
              type="checkbox"
              checked={includePayrollLoans}
              onChange={event => onIncludePayrollLoansChange(event.target.checked)}
              className="size-4 shrink-0 accent-app-teal"
            />
            <span>Incluir Empréstimo Consignado no PDF</span>
          </label>
          <Button
            variant="plain"
            type="button"
            onClick={() => window.print()}
            disabled={!available || isCalculating}
            className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-app-border-strong bg-app-surface px-5 py-2.5 text-sm font-black text-app-fg transition hover:border-app-gold disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Printer className="size-4" aria-hidden="true" />
            Imprimir duas vias
          </Button>
          <Button
            variant="plain"
            type="button"
            onClick={async () => {
              if (ready) {
                onOpen();
                return;
              }
              await onGenerate();
            }}
            disabled={!available || !hasBeneficiary || !required || isGenerating}
            aria-busy={isGenerating}
            className="relative inline-flex min-h-11 w-full overflow-hidden rounded-xl border border-app-border-strong bg-app-surface px-5 py-2.5 text-sm font-black text-app-fg transition hover:border-app-teal disabled:cursor-not-allowed disabled:opacity-45"
          >
            {isGenerating ? (
              <span
                className="absolute inset-y-0 left-0 bg-app-teal-soft transition-[width] duration-500 ease-out"
                style={{ width: `${progress}%` }}
                role="progressbar"
                aria-label="Progresso da geração do documento"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress}
              />
            ) : null}
            <span className="relative z-10 inline-flex items-center justify-center gap-2">
              {isGenerating ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <FileText className="size-4" aria-hidden="true" />}
              {isGenerating ? `${progressLabel} (${Math.max(1, progress)}%)` : ready ? "Abrir PDF em nova aba" : "Gerar documento obrigatório"}
            </span>
          </Button>
          {notice ? (
            <p className="text-xs font-semibold leading-5 text-app-muted" role="status">
              {notice}
            </p>
          ) : null}
        </>
      ) : (
        <p className={styles.unavailable}>Disponível após o cálculo</p>
      )}
    </section>
  );
}
