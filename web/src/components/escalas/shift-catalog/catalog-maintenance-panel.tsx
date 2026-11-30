"use client";

import { useState } from "react";
import {
  CATALOG_MAINTENANCE_OPERATIONS,
  type CatalogMaintenanceOperation,
  type CatalogMaintenancePreview,
  type CatalogMaintenanceResult,
} from "@/lib/escalas/shift-catalog/catalog-maintenance-contracts";
import { buttonClass, panelClass, primaryClass } from "../controls";
import styles from "../escalas.module.css";
import { catalogPost } from "./client";
import local from "./flow.module.css";
import type { useCatalogTask } from "./use-catalog-task";

const actionLabel: Record<CatalogMaintenanceOperation, string> = {
  KEEP_ORDER: "Preencher lacunas mantendo a ordem",
  BY_TIME: "Ordenar pelo horário de entrada",
  DELETE_UNUSED: "Encontrar horários sem uso",
};
// Only these operations read all saved references; allow the server's bounded transaction to finish.
const MAINTENANCE_TIMEOUT_MS = 40_000;

export function CatalogMaintenancePanel({ disabled, task, onChange }: {
  disabled: boolean; task: ReturnType<typeof useCatalogTask>; onChange: () => void;
}) {
  const [preview, setPreview] = useState<CatalogMaintenancePreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [notice, setNotice] = useState("");
  const busy = disabled || Boolean(task.busy);
  const removal = preview?.operation === "DELETE_UNUSED";

  function reset() {
    setPreview(null);
    setConfirmed(false);
    setNotice("");
  }

  async function buildPreview(operation: CatalogMaintenanceOperation) {
    if (busy) return;
    reset();
    await task.run("Conferindo os horários da empresa…", async signal => {
      const result = await catalogPost<CatalogMaintenancePreview>("/api/escalas/turnos", { action: "PREVIEW_CATALOG_MAINTENANCE", operation }, signal, MAINTENANCE_TIMEOUT_MS);
      if (result.operation !== operation || !Array.isArray(result.changes) ||
        (typeof result.blockedReason !== "string" && !/^[a-f0-9]{64}$/.test(result.previewId))) {
        throw new Error("O servidor não retornou a prévia solicitada. Consulte novamente.");
      }
      return result;
    }, setPreview, { focusOnError: true });
  }

  async function apply() {
    if (busy || !preview || !confirmed || preview.blockedReason || !preview.changes.length) return;
    const { operation, previewId } = preview;
    // A nova tentativa sempre começa por uma nova prévia, inclusive após conflito ou resposta perdida.
    reset();
    await task.run("Aplicando alterações no catálogo…", async signal => {
      const result = await catalogPost<CatalogMaintenanceResult>("/api/escalas/turnos", { action: "APPLY_CATALOG_MAINTENANCE", operation, previewId, confirm: true }, signal, MAINTENANCE_TIMEOUT_MS);
      if (!Number.isInteger(result.changedCount) || result.changedCount < 0) {
        throw new Error("O servidor não confirmou a atualização. Consulte o catálogo para verificar o resultado.");
      }
      return result;
    },
    ({ changedCount }) => {
      setNotice(operation === "DELETE_UNUSED"
        ? `${changedCount} ${changedCount === 1 ? "horário excluído" : "horários excluídos"} do catálogo.`
        : `${changedCount} ${changedCount === 1 ? "código atualizado" : "códigos atualizados"}. Gere novamente os arquivos TXT que usavam os códigos alterados.`);
      onChange();
    }, { focusOnError: true, onError: message => `${message} Gere uma nova prévia antes de tentar novamente.` });
  }

  return <details className={panelClass}>
    <summary className={styles.disclosureTrigger}>Organizar códigos e horários</summary>
    <p className={styles.muted}>Estas ações abrangem o catálogo de toda a empresa. Escolha o que deseja conferir; nada será alterado até você confirmar.</p>
    <div className={styles.actions}>
      {CATALOG_MAINTENANCE_OPERATIONS.map(operation => <button key={operation} type="button" className={buttonClass}
        disabled={busy} onClick={() => void buildPreview(operation)}>{actionLabel[operation]}</button>)}
    </div>
    {preview && <div className={styles.stackSmall}>
      <h3 className={styles.sectionTitle}>{removal ? "Horários indicados para exclusão" : "Prévia de códigos: de / para"}</h3>
      <p role="status">{preview.changes.length} {preview.changes.length === 1 ? "alteração indicada" : "alterações indicadas"}.
        {preview.protectedCount > 0 && ` ${preview.protectedCount} ${preview.protectedCount === 1 ? "horário protegido" : "horários protegidos"}.`}</p>
      {preview.blockedReason && <p role="alert" className={styles.errorText}>{preview.blockedReason}</p>}
      {!preview.changes.length && !preview.blockedReason && <p>Nenhum horário precisa ser alterado por esta ação.</p>}
      {preview.changes.length > 0 && <ul className={local.rows}>
        {preview.changes.map(({ code, nextCode, markings }) => <li key={code} className={local.row}>
          <strong>{markings.join(" · ")}</strong>
          <p>Código atual: {code}. {nextCode === null ? "Exclusão proposta." : `Novo código: ${nextCode}.`}</p>
        </li>)}
      </ul>}
      {preview.changes.length > 0 && !preview.blockedReason && <>
        <p>{removal
          ? "Não foi encontrado uso no PerfectUtilitares. Isso não confirma se os horários são usados em outro sistema. Confira os arquivos TXT já enviados antes de excluir."
          : "Compare os arquivos TXT já enviados com os códigos acima. Não é possível confirmar o uso em outros sistemas. Depois da alteração, gere novamente os arquivos com os novos códigos."}</p>
        <label className={styles.check}>
          <input type="checkbox" className={styles.checkInput} checked={confirmed} disabled={busy}
            onChange={event => setConfirmed(event.target.checked)} />
          <span>{removal ? "Conferi a lista e autorizo a exclusão dos horários indicados." : "Conferi os códigos e autorizo as alterações indicadas."}</span>
        </label>
        <div className={styles.actions}>
          <button type="button" className={primaryClass} disabled={busy || !confirmed} onClick={() => void apply()}>
            {removal ? "Confirmar exclusão" : "Confirmar alteração de códigos"}
          </button>
          <button type="button" className={buttonClass} disabled={busy} onClick={reset}>Cancelar prévia</button>
        </div>
      </>}
    </div>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
