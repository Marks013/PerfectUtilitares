"use client";

import type { KeyboardEvent } from "react";

import { CheckCircle2, Download, FileSpreadsheet, Loader2, Percent, RotateCcw, ShieldCheck, Trash2, TrendingUp, UploadCloud } from "lucide-react";
import { bytesLabel, competencyFromFileName, fileKey, normalizePercentageInput } from "./reajuste-salarial-workspace-model";
import type { useSalaryAdvanceWorkspaceController } from "./use-salary-advance-workspace";
import { ReajusteSalarialAccessLogoutButton } from "./reajuste-salarial-access-logout-button";
import type { useSalaryRevisionWorkspaceController } from "./salary-revision-workspace";
import { SalaryRevisionWorkspaceView } from "./salary-revision-workspace-view";
import { EventAdjustmentWorkspaceView } from "./event-adjustment-workspace-view";
import { SalaryPercentageCalculator } from "./salary-percentage-calculator";
import styles from "./reajuste-salarial.module.css";

type AdvanceModel = ReturnType<typeof useSalaryAdvanceWorkspaceController>;
type RevisionModel = ReturnType<typeof useSalaryRevisionWorkspaceController>;
type Busy = Pick<AdvanceModel["run"], "busy">;

function AdvanceFiles({ inputRef, files, fileSelectionError, mergeIncoming, removeFile, busy }: AdvanceModel["files"] & Busy) {
  return (
    <>
      <div className="flex items-start gap-3">
        <span className="grid size-10 place-items-center rounded-xl bg-app-surface-strong text-app-teal">
          <FileSpreadsheet className="size-5" aria-hidden="true" />
        </span>
        <div>
          <h2 className="font-black text-app-fg">Competências da antecipação</h2>
          <p className="mt-1 text-sm text-app-muted">Somente .xlsx no padrão MM-AAAA.xlsx. Limite: quatro arquivos.</p>
        </div>
      </div>

      <input
        ref={inputRef}
        id="salary-adjustment-files"
        type="file"
        accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        multiple
        className="peer sr-only"
        disabled={busy}
        onChange={event => {
          mergeIncoming(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      <label
        htmlFor="salary-adjustment-files"
        className={
          "mt-5 flex min-h-32 cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed " +
          "border-app-border-strong bg-app-input px-5 py-6 text-center transition hover:border-app-teal " +
          "peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-app-teal"
        }
      >
        <UploadCloud className="size-7 text-app-teal" aria-hidden="true" />
        <span className="mt-2 text-sm font-black text-app-fg">Selecionar planilhas</span>
        <span className="mt-1 text-xs text-app-subtle">Até 10 MB por arquivo e 20 MB no total</span>
      </label>

      {files.length > 0 ? (
        <ul className="mt-4 space-y-2">
          {files.map(file => (
            <li key={fileKey(file)} className="flex items-center gap-3 rounded-xl border border-app-border bg-app-card px-3 py-3">
              <CheckCircle2 className="size-4 shrink-0 text-app-lime" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-bold text-app-fg">{file.name}</p>
                <p className="mt-0.5 text-xs text-app-subtle">
                  Competência {competencyFromFileName(file.name) ?? "não reconhecida"} · {bytesLabel(file.size)}
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => removeFile(fileKey(file))}
                className="grid size-9 place-items-center app-radius-lg text-app-danger-text hover:bg-app-danger-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-teal"
                aria-label={`Remover ${file.name}`}
              >
                <Trash2 className="size-4" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {fileSelectionError ? (
        <p role="alert" className="mt-4 rounded-xl bg-app-danger-soft p-3 text-sm text-app-fg">
          {fileSelectionError}
        </p>
      ) : null}
    </>
  );
}

function AdvanceScope({ salaryScope, setSalaryScope, excludeAbsentLatest, setExcludeAbsentLatest }: AdvanceModel["scope"]) {
  return (
    <>
      <div className="mt-6 rounded-2xl border border-app-border bg-app-card p-4">
        <label className="flex cursor-pointer items-start gap-3 text-sm font-black text-app-fg">
          <input
            type="checkbox"
            checked={excludeAbsentLatest}
            onChange={event => setExcludeAbsentLatest(event.target.checked)}
            aria-describedby="salary-latest-presence-help"
            className="mt-0.5 size-4 shrink-0 accent-app-teal"
          />
          Excluir colaboradores sem base na última competência
        </label>
        <p id="salary-latest-presence-help" className="mt-2 text-xs leading-5 text-app-muted">
          Desativado por padrão. Ao ativar, retira dos dois PDFs e da conferência toda a apuração de quem não tem base válida na competência mais recente
          importada, incluindo antecipação, bônus e domingos de meses anteriores. Base de R$ 0,00 é mantida. A situação impeditiva continua bloqueando somente o
          mês em que aparece.
        </p>
      </div>

      <div className="mt-6 rounded-2xl border border-app-border bg-app-card p-4">
        <label className="flex cursor-pointer items-start gap-3 text-sm font-black text-app-fg">
          <input
            type="checkbox"
            checked={salaryScope === "drivers-forklift"}
            onChange={event => setSalaryScope(event.target.checked ? "drivers-forklift" : "standard")}
            aria-controls="salary-scope-percentages"
            className="mt-0.5 size-4 shrink-0 accent-app-teal"
          />
          Apurar somente Motoristas e Operador de Empilhadeira
        </label>
        <p className="mt-2 text-xs leading-5 text-app-muted">
          {salaryScope === "drivers-forklift"
            ? "Somente esses cargos entram nos cálculos e relatórios, com o percentual próprio abaixo."
            : "Motoristas e Operador de Empilhadeira ficam fora dos cálculos e relatórios. Os demais cargos usam os percentuais abaixo."}{" "}
          A seleção considera o cargo de cada competência e também vale para bônus e domingos opcionais.
        </p>
      </div>
    </>
  );
}

function AdvancePercentages({
  salaryScope,
  percentage,
  setPercentage,
  packerPercentage,
  setPackerPercentage,
  driverPercentage,
  setDriverPercentage,
  busy,
}: Omit<AdvanceModel["percentages"], "calculatorResetVersion"> & Pick<AdvanceModel["scope"], "salaryScope"> & Busy) {
  return (
    <div id="salary-scope-percentages">
      {salaryScope === "standard" ? (
        <>
          <div className="mt-6">
            <label htmlFor="salary-adjustment-percentage" className="text-sm font-black text-app-fg">
              Percentual restante a pagar (%)
            </label>
            <input
              id="salary-adjustment-percentage"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              placeholder="0,00000"
              value={percentage}
              disabled={busy}
              onChange={event => setPercentage(event.target.value.replaceAll(".", ","))}
              onBlur={() => setPercentage(normalizePercentageInput(percentage))}
              className="mt-2 w-full rounded-xl border border-app-border-strong bg-app-input px-4 py-3 text-base font-bold text-app-fg outline-none transition focus:border-app-teal focus-visible:ring-2 focus-visible:ring-app-teal focus-visible:ring-offset-2 focus-visible:ring-offset-app-surface"
            />
            <p className="mt-2 text-xs leading-5 text-app-muted">Informe somente o percentual que ainda deve ser pago após descontar eventual antecipação.</p>
          </div>

          <div className="mt-5">
            <label htmlFor="salary-adjustment-packer-percentage" className="text-sm font-black text-app-fg">
              Percentual para Embalador a mão (%)
            </label>
            <input
              id="salary-adjustment-packer-percentage"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              aria-describedby="salary-adjustment-packer-help"
              placeholder="0,00000"
              value={packerPercentage}
              disabled={busy}
              onChange={event => setPackerPercentage(event.target.value.replaceAll(".", ","))}
              onBlur={() => setPackerPercentage(normalizePercentageInput(packerPercentage))}
              className="mt-2 w-full rounded-xl border border-app-border-strong bg-app-input px-4 py-3 text-base font-bold text-app-fg outline-none transition focus:border-app-teal focus-visible:ring-2 focus-visible:ring-app-teal focus-visible:ring-offset-2 focus-visible:ring-offset-app-surface"
            />
            <p id="salary-adjustment-packer-help" className="mt-2 text-xs leading-5 text-app-muted">
              Substitui o percentual geral somente quando o cargo da competência é Embalador a mão. Informe o valor aplicável, com até cinco casas decimais.
            </p>
          </div>
        </>
      ) : (
        <div className="mt-6">
          <label htmlFor="salary-adjustment-driver-percentage" className="text-sm font-black text-app-fg">
            Percentual para Motoristas e Operador de Empilhadeira (%)
          </label>
          <input
            id="salary-adjustment-driver-percentage"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0,00000"
            value={driverPercentage}
            disabled={busy}
            onChange={event => setDriverPercentage(event.target.value.replaceAll(".", ","))}
            onBlur={() => setDriverPercentage(normalizePercentageInput(driverPercentage))}
            aria-describedby="salary-adjustment-driver-help"
            className="mt-2 w-full rounded-xl border border-app-border-strong bg-app-input px-4 py-3 text-base font-bold text-app-fg outline-none transition focus:border-app-teal focus-visible:ring-2 focus-visible:ring-app-teal focus-visible:ring-offset-2 focus-visible:ring-offset-app-surface"
          />
          <p id="salary-adjustment-driver-help" className="mt-2 text-xs leading-5 text-app-muted">
            Informe o percentual restante deste sindicato. Aceita até cinco casas decimais; o percentual geral e o de Embalador a mão não são usados nesta
            seleção.
          </p>
        </div>
      )}
    </div>
  );
}

function AdvanceEvents({ includeEvents, setIncludeEvents, eventModel, state }: AdvanceModel["events"] & Pick<AdvanceModel["run"], "state">) {
  return (
    <>
      <div className="mt-6 rounded-2xl border border-app-border bg-app-card p-4">
        <label className="flex cursor-pointer items-start gap-3 text-sm font-black text-app-fg">
          <input
            type="checkbox"
            checked={includeEvents}
            onChange={event => setIncludeEvents(event.target.checked)}
            aria-controls={includeEvents ? "advance-optional-events" : undefined}
            className="mt-0.5 size-4 shrink-0 accent-app-teal"
          />
          Incluir diferenças de bônus e domingos
        </label>
        <p className="mt-2 text-xs leading-5 text-app-muted">
          Opcional. Usa as mesmas folhas mensais e inclui as diferenças dos eventos 565 e 901 no resumo consolidado e na apuração mensal detalhada.
        </p>
      </div>
      {includeEvents ? (
        <div id="advance-optional-events">
          <EventAdjustmentWorkspaceView
            key={eventModel.datasetVersion}
            {...eventModel}
            disabled={state.status === "uploading" || state.status === "processing"}
          />
        </div>
      ) : null}
    </>
  );
}

function AdvanceOutcome({ state }: Pick<AdvanceModel["run"], "state">) {
  return (
    <>
      {state.status === "uploading" || state.status === "processing" ? (
        <div className="mt-5" aria-live="polite">
          <div className="flex justify-between text-xs font-bold text-app-muted">
            <span>{state.status === "uploading" ? "Enviando" : "Consolidando e gerando PDF"}</span>
            <span>{state.status === "uploading" ? `${state.progress}%` : "Processando"}</span>
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-app-surface-strong">
            <div
              className={`h-full rounded-full bg-app-teal transition-all ${state.status === "processing" ? "animate-pulse" : ""}`}
              style={{ width: `${state.progress}%` }}
            />
          </div>
        </div>
      ) : null}

      {state.status === "error" ? (
        <div className="mt-5 rounded-xl border app-border-danger app-bg-danger-soft p-4 text-sm app-text-danger" role="alert">
          <p className="font-bold">Confira os dados antes de gerar o PDF</p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {state.messages.map(message => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {state.status === "success" ? (
        <div className="mt-5 flex gap-3 rounded-xl border app-border-success app-bg-success-soft p-4 text-sm app-text-success" role="status">
          <Download className="size-5 shrink-0" aria-hidden="true" />
          <p className="min-w-0 [overflow-wrap:anywhere]">
            <strong>PDF gerado.</strong> Baixando {state.fileName}.
          </p>
        </div>
      ) : null}
    </>
  );
}

function AdvanceActions({ reset, generate, state, busy, canGenerate }: AdvanceModel["run"]) {
  return (
    <>
      <p className="mt-5 text-xs leading-5 text-app-muted">
        O Resumo Consolidado reúne os totais por colaborador e filial. O Detalhado mostra a apuração mensal. As bases permanecem disponíveis para gerar os dois
        PDFs; Limpar encerra essa seleção.
      </p>
      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:justify-end">
        <button
          type="button"
          onClick={reset}
          className="inline-flex items-center justify-center gap-2 rounded-xl border border-app-border-strong px-5 py-3 text-sm font-black text-app-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-teal"
        >
          <RotateCcw className="size-4" /> Limpar
        </button>
        <button
          type="button"
          onClick={() => generate("summary")}
          disabled={busy || !canGenerate}
          className="inline-flex items-center justify-center gap-2 rounded-xl border border-app-border-strong px-5 py-3 text-sm font-black text-app-fg transition hover:bg-app-surface-strong disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-teal"
        >
          {(state.status === "uploading" || state.status === "processing") && state.pdfKind === "summary" ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Download className="size-4" />
          )}{" "}
          Resumo Consolidado
        </button>
        <button
          type="button"
          onClick={() => generate("detailed")}
          disabled={busy || !canGenerate}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-app-canvas px-5 py-3 text-sm font-black text-white transition hover:opacity-90 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-teal"
        >
          {(state.status === "uploading" || state.status === "processing") && state.pdfKind === "detailed" ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Download className="size-4" />
          )}{" "}
          Detalhado
        </button>
      </div>
    </>
  );
}

function AdvanceAside({ files, totalBytes }: Pick<AdvanceModel["files"], "files" | "totalBytes">) {
  return (
    <aside className="space-y-4">
      <section className={styles.panel}>
        <ShieldCheck className="size-6 text-app-teal" aria-hidden="true" />
        <h2 className="mt-3 font-black text-app-fg">Processamento protegido</h2>
        <p className="mt-2 text-sm leading-6 text-app-muted">
          Os dados salariais são processados em memória. Gere um novo PDF se alterar as bases ou o cálculo.
        </p>
      </section>
      <section className={styles.panel}>
        <h2 className="font-black text-app-fg">Regra da antecipação</h2>
        <p className="mt-2 text-sm leading-6 text-app-muted">
          A base INSS Proc de cada competência usa o percentual geral ou o percentual específico de Embalador a mão, conforme o cargo naquele mês. O resultado é
          arredondado para centavos antes de somar as competências.
        </p>
        <p className="mt-3 text-sm leading-6 text-app-muted">
          Lic. s/ Remuneração, Demitido, Aposent. Invalidez e Detenção bloqueiam antecipação, bônus e domingos somente na competência em que essa situação
          consta na folha.
        </p>
        <dl className="mt-4 grid grid-cols-2 gap-3 text-xs">
          <div className="rounded-xl bg-app-surface-strong p-3">
            <dt className="text-app-subtle">Arquivos</dt>
            <dd className="mt-1 font-black text-app-fg">{files.length}/4</dd>
          </div>
          <div className="rounded-xl bg-app-surface-strong p-3">
            <dt className="text-app-subtle">Tamanho</dt>
            <dd className="mt-1 font-black text-app-fg">{bytesLabel(totalBytes)}</dd>
          </div>
        </dl>
      </section>
    </aside>
  );
}

export function ReajusteSalarialWorkspaceView({
  advanceModel: { files, scope, percentages, events, run },
  mode,
  onModeChange,
  revisionModel,
}: {
  advanceModel: Pick<AdvanceModel, "files" | "scope" | "percentages" | "events" | "run">;
  mode: "advance" | "revision";
  onModeChange: (mode: "advance" | "revision") => void;
  revisionModel: RevisionModel;
}) {
  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const modes = ["advance", "revision"] as const;
    const index = modes.indexOf(mode);
    const nextIndex =
      event.key === "ArrowRight"
        ? (index + 1) % modes.length
        : event.key === "ArrowLeft"
          ? (index + modes.length - 1) % modes.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? modes.length - 1
              : null;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextMode = modes[nextIndex];
    onModeChange(nextMode);
    event.currentTarget.querySelector<HTMLButtonElement>(`#salary-tab-${nextMode}`)?.focus();
  }
  return (
    <div className={styles.workspace}>
      <header className={styles.header}>
        <div>
          <h1>Antecipação e Reajuste Salarial</h1>
          <p className={styles.description}>Confira os arquivos da folha e gere os relatórios em PDF.</p>
        </div>
        <ReajusteSalarialAccessLogoutButton />
      </header>

      <div className={styles.tabs} role="tablist" aria-label="Operação salarial" onKeyDown={handleTabKeyDown}>
        <button
          id="salary-tab-advance"
          type="button"
          role="tab"
          aria-controls="salary-panel-advance"
          tabIndex={mode === "advance" ? 0 : -1}
          aria-selected={mode === "advance"}
          onClick={() => onModeChange("advance")}
          className={styles.tab}
        >
          <TrendingUp className="size-4" aria-hidden="true" /> Antecipação Salarial
        </button>
        <button
          id="salary-tab-revision"
          type="button"
          role="tab"
          aria-controls="salary-panel-revision"
          tabIndex={mode === "revision" ? 0 : -1}
          aria-selected={mode === "revision"}
          onClick={() => onModeChange("revision")}
          className={styles.tab}
        >
          <Percent className="size-4" aria-hidden="true" /> Reajuste Salarial
        </button>
      </div>

      {mode === "revision" ? (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: WAI-ARIA tab panels receive focus after the tab list.
        <div id="salary-panel-revision" role="tabpanel" aria-labelledby="salary-tab-revision" tabIndex={0}>
          <SalaryRevisionWorkspaceView {...revisionModel} />
        </div>
      ) : (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: WAI-ARIA tab panels receive focus after the tab list.
        <div id="salary-panel-advance" className={styles.workflow} role="tabpanel" aria-labelledby="salary-tab-advance" tabIndex={0}>
          <section className={styles.panel}>
            <AdvanceFiles {...files} busy={run.busy} />

            <AdvanceScope {...scope} />
            <AdvancePercentages {...percentages} salaryScope={scope.salaryScope} busy={run.busy} />

            <SalaryPercentageCalculator key={percentages.calculatorResetVersion} />

            <AdvanceEvents {...events} state={run.state} />

            <AdvanceOutcome state={run.state} />

            <AdvanceActions {...run} />
          </section>

          <AdvanceAside files={files.files} totalBytes={files.totalBytes} />
        </div>
      )}
    </div>
  );
}
