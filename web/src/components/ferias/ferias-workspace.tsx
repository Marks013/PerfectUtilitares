"use client";

import { Download, FileSpreadsheet, LoaderCircle, RefreshCw, Trash2, X } from "lucide-react";
import { FeriasResults } from "./ferias-results";
import { useFeriasWorkspace } from "./use-ferias-workspace";
import styles from "./ferias.module.css";
import { Button } from "@/components/ui/button";

const buttonClass = styles.button;

export function FeriasWorkspace() {
  const model = useFeriasWorkspace();
  const canExport = Boolean(model.analysis?.canExport && !model.stale && !model.busy);
  const canFinish = Boolean(model.analysis && !model.busy && (model.stale || model.analysis.canExport));

  return (
    <div className={styles.module}>
      <header className={styles.header}>
        <FileSpreadsheet className="size-7 shrink-0 text-app-teal" aria-hidden="true" />
        <h1 className="text-2xl font-bold">Férias</h1>
      </header>
      <section aria-labelledby="ferias-file-title" className={styles.panel}>
        <h2 id="ferias-file-title" className={styles.panelTitle}>
          Planilha do mês
        </h2>
        <label htmlFor="ferias-file" className="block text-sm font-medium">
          Arquivo de férias
        </label>
        <input
          id="ferias-file"
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          aria-describedby="ferias-file-limit"
          className={styles.file}
          onChange={event => {
            const file = event.target.files?.[0];
            if (file) model.selectFile(file);
            event.target.value = "";
          }}
        />
        <p id="ferias-file-limit" className="text-xs text-app-muted">
          XLSX · até 5 MB e 1.000 colaboradores.
        </p>
        {model.file && (
          <div className="flex min-w-0 items-center justify-between gap-3 app-radius-lg border border-app-border bg-app-surface p-3">
            <span className="min-w-0 break-words text-sm font-medium">{model.file.name}</span>
          </div>
        )}
        <div className={styles.actions}>
          <Button
            variant="plain"
            type="button"
            disabled={!model.file || model.busy}
            onClick={() => void model.run("analisar")}
            className={`${buttonClass} ${styles.primary}`}
          >
            <RefreshCw className="size-4 shrink-0" aria-hidden="true" />
            {model.analysis ? "Analisar novamente" : "Analisar planilha"}
          </Button>
          {model.busy && (
            <Button variant="plain" type="button" onClick={model.cancel} className={`${buttonClass} border border-app-border`}>
              <X className="size-4" aria-hidden="true" />
              Cancelar
            </Button>
          )}
          <Button variant="plain" type="button" onClick={() => model.selectFile(null)} className={`${buttonClass} border border-app-border`}>
            <Trash2 className="size-4" aria-hidden="true" />
            Limpar dados
          </Button>
          <div role="status" aria-live="polite" aria-atomic="true" className="min-w-0 text-sm text-app-muted">
            {model.busy ? (
              <span className="inline-flex items-center gap-2">
                <LoaderCircle className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                {model.phase === "analyzing" ? "Conferindo planilha e benefícios…" : "Preparando sua planilha…"}
              </span>
            ) : model.stale && model.analysis ? (
              "Correções prontas para validar."
            ) : model.download ? (
              "Planilha pronta. Download iniciado."
            ) : model.analysis ? (
              "Análise concluída."
            ) : null}
          </div>
        </div>
        {model.error && (
          <div role="alert" className={styles.error}>
            {model.error}
          </div>
        )}
      </section>
      {model.analysis && <FeriasResults analysis={model.analysis} choices={model.choices} busy={model.busy} stale={model.stale} onChoose={model.choose} />}
      {model.analysis && (
        <div className={styles.exportActions}>
          <p className="text-sm text-app-muted">
            {model.stale
              ? "Aplique as correções para concluir a conferência."
              : model.analysis.canExport
                ? "Conferência concluída. Planilha liberada."
                : "Resolva as pendências antes de baixar."}
          </p>
          {model.download && canExport ? (
            <a className={`${buttonClass} ${styles.primary}`} href={model.download.url} download={model.download.name}>
              <Download className="size-4" aria-hidden="true" />
              Baixar novamente
            </a>
          ) : (
            <Button variant="plain" type="button" disabled={!canFinish} onClick={() => void model.finish()} className={`${buttonClass} ${styles.primary}`}>
              {model.stale ? <RefreshCw className="size-4" aria-hidden="true" /> : <Download className="size-4" aria-hidden="true" />}
              {model.stale ? "Aplicar correções e baixar" : "Baixar planilha"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
