"use client";

import { useId, useState } from "react";
import {
  FPRE113_MAX_TEXT_LENGTH,
  payrollReferencePreviewSchema,
  payrollReferencesAppliedSchema,
  previewPayrollReferencesCommand,
  type PayrollReferencePreview,
} from "@/lib/escalas/shift-catalog/payroll-reference-contracts";
import { buttonClass, Check, controlClass, primaryClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { catalogPost } from "./client";
import type { useCatalogTask } from "./use-catalog-task";

const reasons = {
  INVALID_CODE: "Informe um código numérico válido. Os códigos da folha de 0001 a 1499 podem ser cadastrados.",
  INVALID_CLOCK: "Marcações inválidas ou incompletas.",
  CODE_CONFLICT:
    "Este código já existe com outro horário (ou aparece com horários diferentes no arquivo). O código salvo não é alterado: confira na folha e, se o horário mudou de fato, peça a revisão ao administrador.",
  CLOCK_CONFLICT: "O mesmo horário aparece com códigos diferentes.",
  ESCALAS_CLOCK_EXISTS: "O horário já tem código próprio em Escalas.",
  ESCALAS_CODE_UNKNOWN: "O código a partir de 1500 ainda não existe em Escalas. Confira o código e o horário na folha.",
};
/** Same rule as the server: rejected FPRE113 lines stay out and the valid ones are still registered. */
export function canRegisterPayrollReview(review: {
  result: Pick<PayrollReferencePreview, "additions" | "rejected" | "confirmedEscalaCodes">;
  request: { fpre113?: string };
}) {
  const { additions, rejected, confirmedEscalaCodes } = review.result;
  if (!review.request.fpre113) return additions.length > 0;
  return rejected.length === 0 || additions.length + (confirmedEscalaCodes?.length ?? 0) > 0;
}

const api = "/api/escalas/turnos";
const shown = 40;

export function PayrollReferencePanel({ task }: { task: ReturnType<typeof useCatalogTask> }) {
  const id = useId();
  const [input, setInput] = useState("");
  const [file, setFile] = useState<File>();
  const [includeValidator, setIncludeValidator] = useState(true);
  const [notice, setNotice] = useState("");
  const [issue, setIssue] = useState("");
  const [review, setReview] = useState<{ result: PayrollReferencePreview; request: ReturnType<typeof previewPayrollReferencesCommand.parse> }>();
  const [limits, setLimits] = useState({ additions: shown, rejected: shown });

  async function preview() {
    const supplements = file
      ? []
      : input
          .split(/\r?\n/u)
          .map(line => line.trim())
          .filter(Boolean)
          .map(line => {
            const [code, markings, ...extra] = line.split(";").map(value => value.trim());
            return extra.length ? null : { code, markings };
          });
    const fields = previewPayrollReferencesCommand.safeParse({
      action: "PREVIEW_PAYROLL_REFERENCES",
      supplements,
      includeValidator: !file && includeValidator,
    });
    setReview(undefined);
    setNotice("");
    if (!fields.success) {
      setIssue("Use até 20 linhas no formato “código; horário”, por exemplo: 0007; 07:00 13:00.");
      return;
    }
    if (file && (!file.size || file.size > FPRE113_MAX_TEXT_LENGTH)) {
      setIssue("Selecione um FPRE113 em CSV ou TXT com até 256 KB.");
      return;
    }
    setIssue("");
    await task.run(
      "Conferindo os códigos da folha…",
      async signal => {
        let fpre113: string | undefined;
        if (file) {
          const bytes = await file.arrayBuffer();
          try {
            fpre113 = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          } catch {
            fpre113 = new TextDecoder("windows-1252").decode(bytes);
          }
        }
        const request = { ...fields.data, fpre113 };
        const result = await catalogPost<unknown>(api, request, signal);
        const parsed = payrollReferencePreviewSchema.safeParse(result);
        if (!parsed.success) throw new Error("A prévia dos códigos não pôde ser conferida.");
        return { result: parsed.data, request };
      },
      next => {
        setLimits({ additions: shown, rejected: shown });
        setReview(next);
      },
      { focusOnError: true },
    );
  }

  async function apply() {
    if (!review || !canRegisterPayrollReview(review)) return;
    const { result, request } = review;
    setReview(undefined);
    await task.run(
      "Copiando os códigos confirmados…",
      async signal =>
        payrollReferencesAppliedSchema.parse(
          await catalogPost<unknown>(
            api,
            {
              ...request,
              action: "APPLY_PAYROLL_REFERENCES",
              previewId: result.previewId,
              confirm: true,
            },
            signal,
          ),
        ),
      response => {
        setNotice(
          response.confirmed === undefined
            ? `Códigos copiados: ${response.copied}. Entradas pendentes de conferência: ${response.skipped}.`
            : `FPRE113 registrado. Novos códigos da folha: ${response.copied}. Códigos de Escalas confirmados na folha: ${response.confirmed}.`,
        );
      },
      { focusOnError: true },
    );
  }

  const blocked = Boolean(task.busy);
  const links = review?.result.additions.filter(row => row.linkOnly).length ?? 0;
  return (
    <div className={layoutStyles.stackSmall}>
      <div className={formStyles.field}>
        <label className={formStyles.fieldLabel} htmlFor={`${id}-fpre113`}>
          Arquivo FPRE113
        </label>
        <input
          id={`${id}-fpre113`}
          type="file"
          accept=".csv,.txt"
          className={controlClass}
          disabled={blocked}
          aria-invalid={Boolean(file && issue)}
          aria-describedby={`${id}-fpre113-hint${file && issue ? ` ${id}-issue` : ""}`}
          onChange={event => {
            setFile(event.target.files?.[0]);
            setReview(undefined);
            setIssue("");
            setNotice("");
          }}
        />
      </div>
      <p className={textStyles.muted} id={`${id}-fpre113-hint`}>
        Selecione o cadastro completo em CSV ou TXT com as colunas Código e Horários ou com as marcações em Entrada e Saída.
      </p>
      <Check
        label="Incluir códigos atuais do Validador"
        checked={!file && includeValidator}
        disabled={blocked || Boolean(file)}
        onChange={value => {
          setIncludeValidator(value);
          setReview(undefined);
          setNotice("");
        }}
      />
      <div className={formStyles.field}>
        <label className={formStyles.fieldLabel} htmlFor={id}>
          Códigos oficiais adicionais (opcional)
        </label>
        <textarea
          id={id}
          rows={3}
          maxLength={1200}
          className={controlClass}
          disabled={blocked || Boolean(file)}
          value={input}
          aria-invalid={Boolean(!file && issue)}
          aria-describedby={`${id}-hint${!file && issue ? ` ${id}-issue` : ""}`}
          onChange={event => {
            setInput(event.target.value);
            setReview(undefined);
            setIssue("");
            setNotice("");
          }}
        />
      </div>
      <p className={textStyles.muted} id={`${id}-hint`}>
        Use uma linha por código da folha: código; entrada saída. Se houver intervalo, informe as quatro marcações.
      </p>
      {issue && (
        <p id={`${id}-issue`} role="alert">
          {issue}
        </p>
      )}
      <button type="button" className={buttonClass} disabled={blocked} onClick={() => void preview()}>
        Conferir códigos da folha
      </button>
      {review && (
        <section aria-label="Prévia da cópia dos códigos">
          <p role="status">
            Para copiar: {review.result.additions.length}. Já salvos: {review.result.existing}. Pendências: {review.result.rejected.length}.
          </p>
          {review.result.confirmedEscalaCodes && <p>Códigos de Escalas confirmados na folha: {review.result.confirmedEscalaCodes.length}.</p>}
          {review.request.fpre113 && review.result.rejected.length > 0 && <p>As linhas com pendência ficam de fora; as demais serão registradas.</p>}
          {review.result.cutoverPaused && <p>A troca do catálogo está em conferência. Copiar códigos não libera automaticamente as exportações.</p>}
          {links > 0 && (
            <p>
              {links} {links === 1 ? "código será usado" : "códigos serão usados"} só como vínculo. Os mesmos horários já têm turno em Escalas.
            </p>
          )}
          {review.result.additions.length > 0 && (
            <details className={disclosureStyles.disclosure}>
              <summary>Ver códigos que serão copiados</summary>
              <ul>
                {review.result.additions.slice(0, limits.additions).map(row => (
                  <li key={row.code}>
                    {String(row.code).padStart(4, "0")} — {row.markings}
                    {row.linkOnly && " · Só vínculos"}
                  </li>
                ))}
              </ul>
              {limits.additions < review.result.additions.length && (
                <button type="button" className={buttonClass} onClick={() => setLimits(old => ({ ...old, additions: old.additions + shown }))}>
                  Mostrar mais códigos
                </button>
              )}
            </details>
          )}
          {review.result.rejected.length > 0 && (
            <details className={disclosureStyles.disclosure} open>
              <summary>Ver códigos que não serão copiados</summary>
              <ul>
                {review.result.rejected.slice(0, limits.rejected).map(row => (
                  <li key={JSON.stringify(row)}>
                    {row.code} — {row.markings}: {reasons[row.reason]}
                  </li>
                ))}
              </ul>
              {limits.rejected < review.result.rejected.length && (
                <button type="button" className={buttonClass} onClick={() => setLimits(old => ({ ...old, rejected: old.rejected + shown }))}>
                  Mostrar mais pendências
                </button>
              )}
            </details>
          )}
          <button type="button" className={primaryClass} disabled={blocked || !canRegisterPayrollReview(review)} onClick={() => void apply()}>
            {review.request.fpre113 ? "Registrar FPRE113 conferido" : `Copiar ${review.result.additions.length} códigos conferidos`}
          </button>
        </section>
      )}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
