"use client";

import { useId, useState } from "react";
import { payrollReferencePreviewSchema, payrollReferencesAppliedSchema, previewPayrollReferencesCommand,
  type PayrollReferencePreview, type PayrollReferenceSupplement } from "@/lib/escalas/shift-catalog/payroll-reference-contracts";
import { buttonClass, Check, controlClass, panelClass, primaryClass } from "../controls";
import styles from "../escalas.module.css";
import { catalogPost } from "./client";
import type { useCatalogTask } from "./use-catalog-task";

const reasons = {
  INVALID_CODE: "Código fora da faixa 0001–1299.",
  INVALID_CLOCK: "Marcações inválidas ou incompletas.",
  CODE_CONFLICT: "O mesmo código aparece com horários diferentes.",
  CLOCK_CONFLICT: "O mesmo horário aparece com códigos diferentes.",
  ESCALAS_CLOCK_EXISTS: "O horário já tem código próprio em Escalas.",
};
const api = "/api/escalas/turnos";
const shown = 40;

export function PayrollReferencePanel({ disabled, task, onChanged }: {
  disabled: boolean; task: ReturnType<typeof useCatalogTask>; onChanged: () => void;
}) {
  const id = useId();
  const [input, setInput] = useState("");
  const [includeValidator, setIncludeValidator] = useState(true);
  const [notice, setNotice] = useState("");
  const [issue, setIssue] = useState("");
  const [review, setReview] = useState<{ result: PayrollReferencePreview; supplements: PayrollReferenceSupplement[]; includeValidator: boolean }>();
  const [limits, setLimits] = useState({ additions: shown, rejected: shown });

  async function preview() {
    const supplements = input.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).map(line => {
      const [code, markings, ...extra] = line.split(";").map(value => value.trim());
      return extra.length ? null : { code, markings };
    });
    const request = previewPayrollReferencesCommand.safeParse({ action: "PREVIEW_PAYROLL_REFERENCES", supplements, includeValidator });
    setReview(undefined); setNotice("");
    if (!request.success) { setIssue("Use até 20 linhas no formato “código; horário”, por exemplo: 0007; 07:00 13:00."); return; }
    setIssue("");
    await task.run("Conferindo os códigos da folha…", async signal => {
      const result = await catalogPost<unknown>(api, request.data, signal);
      const parsed = payrollReferencePreviewSchema.safeParse(result);
      if (!parsed.success) throw new Error("A prévia dos códigos não pôde ser conferida.");
      return parsed.data;
    }, result => {
      setLimits({ additions: shown, rejected: shown });
      setReview({ result, supplements: request.data.supplements, includeValidator: request.data.includeValidator });
    }, { focusOnError: true });
  }

  async function apply() {
    if (!review?.result.additions.length) return;
    const { result, supplements } = review;
    setReview(undefined);
    await task.run("Copiando os códigos confirmados…", async signal => payrollReferencesAppliedSchema.parse(await catalogPost<unknown>(api, {
      action: "APPLY_PAYROLL_REFERENCES", supplements, includeValidator: review.includeValidator, previewId: result.previewId, confirm: true,
    }, signal)), response => {
      setNotice(`Códigos copiados: ${response.copied}. Entradas pendentes de conferência: ${response.skipped}. Nenhuma escala foi alterada.`);
      if (response.copied > 0) onChanged();
    },
    { focusOnError: true });
  }

  const blocked = disabled || Boolean(task.busy);
  const links = review?.result.additions.filter(row => row.linkOnly).length ?? 0;
  return <details className={panelClass}>
    <summary className={styles.disclosureTrigger}>Importar códigos da folha para Escalas</summary>
    <p>Confira a cópia dos códigos do Validador. Depois de copiados, os códigos ficam em Escalas e não acompanham mudanças no Validador.</p>
    <Check label="Incluir códigos atuais do Validador" checked={includeValidator} disabled={blocked}
      onChange={value => { setIncludeValidator(value); setReview(undefined); setNotice(""); }} />
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>Códigos oficiais adicionais (opcional)</label>
      <textarea id={id} rows={3} maxLength={1200} className={controlClass} disabled={blocked}
        value={input} aria-invalid={Boolean(issue)} aria-describedby={`${id}-hint${issue ? ` ${id}-issue` : ""}`}
        onChange={event => { setInput(event.target.value); setReview(undefined); setIssue(""); setNotice(""); }} />
    </div>
    <p className={styles.muted} id={`${id}-hint`}>Use uma linha por código da folha: código; entrada saída. Se houver intervalo, informe as quatro marcações.</p>
    {issue && <p id={`${id}-issue`} role="alert">{issue}</p>}
    <button type="button" className={buttonClass} disabled={blocked} onClick={() => void preview()}>Conferir códigos da folha</button>
    {review && <section aria-label="Prévia da cópia dos códigos">
      <p role="status">Para copiar: {review.result.additions.length}. Já salvos: {review.result.existing}. Pendências: {review.result.rejected.length}.</p>
      {review.result.cutoverPaused && <p>A troca do catálogo está em conferência. Copiar códigos não libera automaticamente as exportações.</p>}
      {links > 0 && <p>{links} {links === 1 ? "código será usado" : "códigos serão usados"} só no TXT de vínculos. Os mesmos horários já têm turno em Escalas.</p>}
      {review.result.additions.length > 0 && <details className={styles.disclosure}>
        <summary>Ver códigos que serão copiados</summary>
        <ul>{review.result.additions.slice(0, limits.additions).map(row =>
          <li key={row.code}>{String(row.code).padStart(4, "0")} — {row.markings}{row.linkOnly && " · Só vínculos"}</li>)}</ul>
        {limits.additions < review.result.additions.length && <button type="button" className={buttonClass}
          onClick={() => setLimits(old => ({ ...old, additions: old.additions + shown }))}>Mostrar mais códigos</button>}
      </details>}
      {review.result.rejected.length > 0 && <details className={styles.disclosure} open>
        <summary>Ver códigos que não serão copiados</summary>
        <ul>{review.result.rejected.slice(0, limits.rejected).map(row =>
          <li key={JSON.stringify(row)}>{row.code} — {row.markings}: {reasons[row.reason]}</li>)}</ul>
        {limits.rejected < review.result.rejected.length && <button type="button" className={buttonClass}
          onClick={() => setLimits(old => ({ ...old, rejected: old.rejected + shown }))}>Mostrar mais pendências</button>}
      </details>}
      <button type="button" className={primaryClass} disabled={blocked || review.result.additions.length === 0} onClick={() => void apply()}>
        Copiar {review.result.additions.length} códigos conferidos
      </button>
    </section>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
