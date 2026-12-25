"use client";

import {
  AlertCircle,
  CalendarDays,
  Check,
  CheckCircle2,
  FileSpreadsheet,
  FileText,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Trash2,
  UploadCloud,
  UsersRound,
} from "lucide-react";
import type { UseFormRegisterReturn } from "react-hook-form";
import { bytesLabel } from "@/components/unimed/form-utils";
import type { ImportForm } from "./unimed-import-request";
import { fileKey, mergeFiles, type PayrollLoanResult, type RequestState, selectedMonthLabel } from "./unimed-import-workspace-model";
import { Button } from "@/components/ui/button";

type SetFiles = (name: Exclude<keyof ImportForm, "competency">, files: File[]) => void;

// A lista "accept" também traz tipos MIME, que não dizem nada a quem usa: mostra só as extensões.
const acceptedExtensions = (accept: string) =>
  accept
    .split(",")
    .filter(type => type.startsWith("."))
    .join(" ou ");

function FileGroup({
  id,
  title,
  description,
  accept,
  multiple,
  files,
  onFiles,
  onRemove,
  icon: Icon,
  disabled,
}: {
  id: string;
  title: string;
  description: string;
  accept: string;
  multiple: boolean;
  files: File[];
  onFiles: (files: File[]) => void;
  onRemove: (key: string) => void;
  icon: typeof FileText;
  disabled: boolean;
}) {
  return (
    <section className="rounded-2xl border border-app-border bg-app-surface p-4 sm:p-5">
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-app-surface-strong text-app-teal">
          <Icon className="size-5" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-black text-app-fg">{title}</h3>
          <p className="mt-1 text-xs leading-5 text-app-muted">{description}</p>
        </div>
      </div>

      <input
        id={id}
        type="file"
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        className="sr-only"
        onChange={event => {
          onFiles(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      <label
        htmlFor={id}
        className="mt-4 flex min-h-24 cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-app-border-strong bg-app-input px-4 py-4 text-center transition hover:border-app-teal"
      >
        <UploadCloud className="size-6 text-app-teal" aria-hidden="true" />
        <span className="mt-2 text-sm font-black text-app-fg">Selecionar {multiple ? "arquivos" : "arquivo"}</span>
        <span className="mt-1 text-xs text-app-subtle">{acceptedExtensions(accept)}</span>
      </label>

      {files.length === 0 ? (
        <p className="mt-3 text-center text-xs text-app-subtle">Nenhum arquivo selecionado.</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {files.map(file => (
            <li key={fileKey(file)} className="flex items-center gap-3 app-radius-lg border border-app-border bg-app-card px-3 py-2">
              <Check className="size-4 shrink-0 text-app-lime" />
              <span className="min-w-0 flex-1 truncate text-xs font-bold text-app-fg">{file.name}</span>
              <span className="shrink-0 text-xs tabular-nums text-app-subtle">{bytesLabel(file.size)}</span>
              <Button
                variant="plain"
                type="button"
                onClick={() => onRemove(fileKey(file))}
                disabled={disabled}
                className="grid size-8 shrink-0 place-items-center app-radius-lg text-app-danger-text transition hover:bg-app-danger-soft"
                aria-label={`Remover ${file.name}`}
              >
                <Trash2 className="size-4" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function UnimedImportCompetency({ competencyField, disabled }: { competencyField: UseFormRegisterReturn<"competency">; disabled: boolean }) {
  return (
    <section className="app-radius-lg border border-app-border bg-app-card p-5 shadow-app sm:p-6">
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-app-surface-strong text-app-gold">
          <CalendarDays className="size-5" aria-hidden="true" />
        </span>
        <div>
          <h2 className="text-lg font-black text-app-fg">Competência</h2>
          <p className="mt-1 text-sm text-app-muted">Mês que será validado e publicado.</p>
        </div>
      </div>
      <label htmlFor="unimed-import-competency" className="mt-5 block text-sm font-bold text-app-fg">
        Mês e ano
        <span className="ml-1 text-app-danger-text">*</span>
      </label>
      <input
        id="unimed-import-competency"
        type="month"
        min="2020-01"
        max="2100-12"
        {...competencyField}
        disabled={disabled}
        className="mt-2 min-h-11 w-full max-w-xs rounded-xl border border-app-border bg-app-input px-3 py-2.5 text-sm font-bold text-app-fg focus:border-app-teal disabled:opacity-50"
      />
    </section>
  );
}

type SourceFilesProps = Pick<ImportForm, "beneficiaryFiles" | "invoiceFiles" | "addressFiles"> & { isBusy: boolean; setFiles: SetFiles };

export function UnimedImportSourceFiles({ addressFiles, beneficiaryFiles, invoiceFiles, isBusy, setFiles }: SourceFilesProps) {
  return (
    <section className="app-radius-lg border border-app-border bg-app-card p-5 shadow-app sm:p-6">
      <div className="mb-5">
        <h2 className="text-lg font-black text-app-fg">Arquivos de origem</h2>
        <p className="mt-1 text-sm text-app-muted">
          Importe uma ou mais fontes, em qualquer combinação. Máximo de 50 CSVs, 10 MB por arquivo e 20 MB no conjunto.
        </p>
        <p className="mt-2 text-xs font-semibold text-app-gold">
          Atenção: os dois conjuntos usam os mesmos nomes de lojas. Confira os cabeçalhos antes de selecionar.
        </p>
      </div>
      <div className={`grid gap-4 lg:grid-cols-2 ${isBusy ? "pointer-events-none opacity-60" : ""}`}>
        <FileGroup
          disabled={isBusy}
          id="unimed-beneficiary-files"
          title="Beneficiários"
          description="Cadastro: deve conter CODIGO, NOME, DATA DE NASCIMENTO, DATA DE INCLUSAO e CNPJ."
          accept=".csv,text/csv"
          multiple
          files={beneficiaryFiles}
          onFiles={files => setFiles("beneficiaryFiles", mergeFiles(beneficiaryFiles, files))}
          onRemove={key =>
            setFiles(
              "beneficiaryFiles",
              beneficiaryFiles.filter(file => fileKey(file) !== key),
            )
          }
          icon={UsersRound}
        />
        <FileGroup
          disabled={isBusy}
          id="unimed-invoice-files"
          title="Faturas"
          description="Coparticipação: deve conter CONTRATO, CARTAO, BENEFICIARIO, ITEM e VALOR."
          accept=".csv,text/csv"
          multiple
          files={invoiceFiles}
          onFiles={files => setFiles("invoiceFiles", mergeFiles(invoiceFiles, files))}
          onRemove={key =>
            setFiles(
              "invoiceFiles",
              invoiceFiles.filter(file => fileKey(file) !== key),
            )
          }
          icon={FileText}
        />
        <div className="lg:col-span-2">
          <FileGroup
            disabled={isBusy}
            id="unimed-address-file"
            title="Endereços"
            description="Uma única planilha XLSX com a base de endereços."
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            multiple={false}
            files={addressFiles}
            onFiles={files => setFiles("addressFiles", files.slice(0, 1))}
            onRemove={() => setFiles("addressFiles", [])}
            icon={FileSpreadsheet}
          />
        </div>
      </div>
    </section>
  );
}

type PayrollLoanProps = {
  files: File[];
  isBusy: boolean;
  isImporting: boolean;
  state: RequestState<PayrollLoanResult>;
  setFiles: SetFiles;
  onImport: () => void;
};

export function UnimedImportPayrollLoan({ files, isBusy, isImporting, onImport, setFiles, state }: PayrollLoanProps) {
  return (
    <section className="app-radius-lg border border-app-border bg-app-card p-5 shadow-app sm:p-6">
      <div className="mb-5">
        <h2 className="text-lg font-black text-app-fg">Empréstimo Consignado</h2>
        <p className="mt-1 text-sm text-app-muted">
          Importação independente por competência. Use preferencialmente o arquivo bruto, na aba Planilha1. A aba GERAL também é aceita quando contém todos os
          campos essenciais.
        </p>
      </div>
      <div className={isBusy ? "pointer-events-none opacity-60" : ""}>
        <FileGroup
          disabled={isBusy}
          id="unimed-payroll-loan-file"
          title="Planilha de consignados"
          description="Uma planilha XLSX, com até 10 MB. O vínculo prioriza o CPF e usa a matrícula somente como alternativa segura."
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          multiple={false}
          files={files}
          onFiles={files => setFiles("payrollLoanFiles", files.slice(0, 1))}
          onRemove={() => setFiles("payrollLoanFiles", [])}
          icon={FileSpreadsheet}
        />
      </div>
      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-app-muted">A importação substitui somente os consignados da competência selecionada.</p>
        <Button
          variant="plain"
          type="button"
          onClick={onImport}
          disabled={isBusy}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-app-action-blue px-4 py-2.5 text-sm font-black text-app-action-text transition hover:brightness-110 disabled:cursor-wait disabled:opacity-55"
        >
          {isImporting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ShieldCheck className="size-4" aria-hidden="true" />}
          Importar consignados
        </Button>
      </div>

      {state.status === "uploading" || state.status === "processing" ? (
        <div className="mt-4 rounded-xl border border-app-border bg-app-surface p-4" aria-live="polite">
          <div className="flex items-center gap-2 text-sm font-black text-app-fg">
            <Loader2 className="size-4 animate-spin text-app-teal" />
            {state.status === "uploading" ? `${state.progress}% enviado` : "Validando e vinculando contratos"}
          </div>
        </div>
      ) : null}

      {state.status === "error" ? (
        <div className="mt-4 rounded-xl border border-app-danger-border bg-app-danger-soft p-4" role="alert">
          <div className="flex items-center gap-2 font-black text-app-fg">
            <AlertCircle className="size-4 text-app-danger-text" />
            Consignados não importados
          </div>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-app-muted">
            {state.messages.map(message => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {state.status === "success" ? (
        <div className="mt-4 rounded-xl border border-app-success-border bg-app-success-soft p-4" aria-live="polite">
          <div className="flex items-center gap-2 font-black text-app-fg">
            <CheckCircle2 className="size-5 text-app-lime" />
            {state.result.idempotent ? "Consignados já estavam atualizados" : "Consignados importados"}
          </div>
          <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <dt className="text-xs text-app-muted">Contratos</dt>
              <dd className="font-black text-app-fg">{state.result.summary.payrollLoans.toLocaleString("pt-BR")}</dd>
            </div>
            <div>
              <dt className="text-xs text-app-muted">Total das parcelas</dt>
              <dd className="font-black text-app-fg">
                {state.result.summary.totalInstallmentAmount.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-app-muted">Aba processada</dt>
              <dd className="font-black text-app-fg">{state.result.summary.sourceSheet}</dd>
            </div>
            <div>
              <dt className="text-xs text-app-muted">Vínculos por CPF</dt>
              <dd className="font-black text-app-fg">{state.result.summary.matchedByCpf.toLocaleString("pt-BR")}</dd>
            </div>
            <div>
              <dt className="text-xs text-app-muted">Vínculos por matrícula</dt>
              <dd className="font-black text-app-fg">{state.result.summary.matchedByRegistration.toLocaleString("pt-BR")}</dd>
            </div>
            <div>
              <dt className="text-xs text-app-muted">Sem vínculo</dt>
              <dd className="font-black text-app-fg">{state.result.summary.unmatched.toLocaleString("pt-BR")}</dd>
            </div>
          </dl>
          {state.result.summary.warnings > 0 ? (
            <p className="mt-3 text-xs font-bold text-app-gold">{state.result.summary.warnings.toLocaleString("pt-BR")} alerta(s) de validação.</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

type SelectionSummaryProps = {
  competency: string;
  beneficiaryCount: number;
  invoiceCount: number;
  addressCount: number;
  totalBytes: number;
  isBusy: boolean;
  onImport: () => void;
  onReset: () => void;
};

export function UnimedImportSelectionSummary({
  addressCount,
  beneficiaryCount,
  competency,
  invoiceCount,
  isBusy,
  onImport,
  onReset,
  totalBytes,
}: SelectionSummaryProps) {
  return (
    <section className="app-radius-lg border border-app-border bg-app-card p-5 shadow-app">
      <h2 className="font-black text-app-fg">Resumo da seleção</h2>
      <dl className="mt-4 space-y-3 text-sm">
        <div className="flex justify-between gap-3">
          <dt className="text-app-muted">Competência</dt>
          <dd className="font-black text-app-fg">{selectedMonthLabel(competency)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-app-muted">CSVs beneficiários</dt>
          <dd className="font-black tabular-nums text-app-fg">{beneficiaryCount}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-app-muted">CSVs faturas</dt>
          <dd className="font-black tabular-nums text-app-fg">{invoiceCount}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-app-muted">XLSX endereço</dt>
          <dd className="font-black tabular-nums text-app-fg">{addressCount}</dd>
        </div>
        <div className="flex justify-between gap-3 border-t border-app-border pt-3">
          <dt className="text-app-muted">Tamanho total</dt>
          <dd className="font-black tabular-nums text-app-fg">{bytesLabel(totalBytes)}</dd>
        </div>
      </dl>

      <div className="mt-5 grid gap-3">
        <Button
          variant="plain"
          type="button"
          onClick={onImport}
          disabled={isBusy}
          className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-app-action-blue px-4 py-3 text-sm font-black text-app-action-text transition hover:brightness-110 disabled:cursor-wait disabled:opacity-55"
        >
          {isBusy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ShieldCheck className="size-4" aria-hidden="true" />}
          Importar fontes selecionadas
        </Button>
        <Button
          variant="plain"
          type="button"
          onClick={onReset}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-app-border-strong bg-app-surface px-4 py-2.5 text-sm font-black text-app-fg"
        >
          <RotateCcw className="size-4" aria-hidden="true" />
          Limpar
        </Button>
      </div>
    </section>
  );
}
