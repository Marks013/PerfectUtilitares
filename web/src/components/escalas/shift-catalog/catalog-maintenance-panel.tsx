"use client";

import { useState } from "react";
import {
  CATALOG_MAINTENANCE_OPERATIONS,
  type CatalogMaintenanceOperation,
  type CatalogMaintenancePreview,
  type CatalogMaintenanceResult,
} from "@/lib/escalas/shift-catalog/catalog-maintenance-contracts";
import { readTurnoClockMarks } from "@/lib/escalas/shift-catalog/domain";
import { buttonClass, panelClass, primaryClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { catalogPost, catalogRequest } from "./client";
import local from "./flow.module.css";
import type { useCatalogTask } from "./use-catalog-task";

const actionLabel: Record<CatalogMaintenanceOperation, string> = {
  KEEP_ORDER: "Preencher lacunas mantendo a ordem",
  BY_TIME: "Ordenar pelo horário de entrada",
  DELETE_UNUSED: "Encontrar horários sem uso",
};
const MAINTENANCE_TIMEOUT_MS = 40_000;
const sampleSize = 12;
const endpoint = "/api/escalas/turnos";

async function readCatalogPreparationSeal(signal: AbortSignal) {
  const status = await catalogRequest<{ sealedAt: string | null }>(`${endpoint}?limit=1`, { signal });
  if (status.sealedAt === null) return false;
  if (typeof status.sealedAt === "string" && Number.isFinite(Date.parse(status.sealedAt))) return true;
  throw new Error("Não foi possível conferir se os códigos já foram fixados. Consulte novamente.");
}

export function CatalogMaintenancePanel({
  sealed,
  task,
  onSeal,
  onChange,
}: {
  sealed: boolean;
  task: ReturnType<typeof useCatalogTask>;
  onSeal: () => void;
  onChange: () => void;
}) {
  const [ready, setReady] = useState(false);
  const [preview, setPreview] = useState<CatalogMaintenancePreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [notice, setNotice] = useState("");
  const busy = Boolean(task.busy);
  const removal = preview?.operation === "DELETE_UNUSED";

  function reset() {
    setPreview(null);
    setConfirmed(false);
    setNotice("");
  }

  async function checkStatus() {
    if (busy || sealed) return;
    await task.run(
      "Conferindo a situação dos códigos…",
      readCatalogPreparationSeal,
      current => {
        if (current) onSeal();
        else setReady(true);
      },
      { focusOnError: true },
    );
  }

  async function buildPreview(operation: CatalogMaintenanceOperation) {
    if (busy || sealed || !ready) return;
    reset();
    const finished = await task.run(
      "Conferindo o catálogo global…",
      async signal => {
        if (await readCatalogPreparationSeal(signal)) return null;
        const result = await catalogPost<CatalogMaintenancePreview>(
          endpoint,
          { action: "PREVIEW_CATALOG_MAINTENANCE", operation },
          signal,
          MAINTENANCE_TIMEOUT_MS,
        );
        if (
          result.operation !== operation ||
          !Array.isArray(result.changes) ||
          !Number.isInteger(result.protectedCount) ||
          result.protectedCount < 0 ||
          result.changes.some(
            row =>
              !row ||
              !Number.isInteger(row.code) ||
              row.code < 1500 ||
              (row.nextCode !== null && (!Number.isInteger(row.nextCode) || row.nextCode < 1500)) ||
              !Array.isArray(row.markings) ||
              !readTurnoClockMarks(row.markings.join(" ")),
          ) ||
          (typeof result.blockedReason !== "string" && !/^[a-f0-9]{64}$/.test(result.previewId))
        ) {
          throw new Error("O servidor não retornou a prévia solicitada. Consulte novamente.");
        }
        return result;
      },
      result => {
        if (result) setPreview(result);
        else onSeal();
      },
      { focusOnError: true },
    );
    if (!finished) setReady(false);
  }

  async function apply() {
    if (busy || sealed || !ready || !preview || !confirmed || preview.blockedReason || !preview.changes.length) return;
    const { operation, previewId } = preview;
    // A nova tentativa sempre começa por uma nova prévia, inclusive após conflito ou resposta perdida.
    reset();
    const finished = await task.run(
      "Aplicando alterações no catálogo global…",
      async signal => {
        if (await readCatalogPreparationSeal(signal)) return null;
        const result = await catalogPost<CatalogMaintenanceResult>(
          endpoint,
          { action: "APPLY_CATALOG_MAINTENANCE", operation, previewId, confirm: true },
          signal,
          MAINTENANCE_TIMEOUT_MS,
        );
        if (!Number.isInteger(result.changedCount) || result.changedCount < 0) {
          throw new Error("O servidor não confirmou a atualização. Consulte o catálogo para verificar o resultado.");
        }
        return result;
      },
      result => {
        if (!result) {
          onSeal();
          return;
        }
        const { changedCount } = result;
        setNotice(
          operation === "DELETE_UNUSED"
            ? `${changedCount} ${changedCount === 1 ? "horário excluído" : "horários excluídos"} do catálogo global.`
            : `${changedCount} ${changedCount === 1 ? "código atualizado" : "códigos atualizados"}. Se já gerou algum relatório de horários, gere um novo com os códigos atualizados.`,
        );
        onChange();
      },
      { focusOnError: true, onError: message => `${message} Consulte a situação e gere uma nova prévia antes de tentar novamente.` },
    );
    if (!finished) setReady(false);
  }

  return (
    <details className={panelClass}>
      <summary className={disclosureStyles.disclosureTrigger}>Preparar códigos e horários</summary>
      {sealed ? (
        <p role="status">
          <strong>Códigos definitivos.</strong> A renumeração e a limpeza em lote estão encerradas; um horário sem uso ainda pode ser editado ou excluído na
          lista. Você ainda pode cadastrar novos horários, arquivar ou restaurar pelo mesmo código.
        </p>
      ) : (
        <>
          <p className={textStyles.muted}>
            A preparação vale apenas para o catálogo global de Escalas, a partir do código 1500. Ela termina quando essa numeração é fixada. Códigos da folha e
            referências de publicações não mudam. Nenhuma exclusão ou renumeração acontece antes da confirmação.
          </p>
          {!ready ? (
            <button type="button" className={buttonClass} disabled={busy} onClick={() => void checkStatus()}>
              Consultar situação dos códigos
            </button>
          ) : (
            <div className={layoutStyles.actions}>
              {CATALOG_MAINTENANCE_OPERATIONS.map(operation => (
                <button key={operation} type="button" className={buttonClass} disabled={busy} onClick={() => void buildPreview(operation)}>
                  {actionLabel[operation]}
                </button>
              ))}
            </div>
          )}
          {preview && (
            <div className={layoutStyles.stackSmall}>
              <h3 className={textStyles.sectionTitle}>{removal ? "Horários indicados para exclusão" : "Prévia de códigos: de / para"}</h3>
              <p role="status">
                {preview.changes.length} {preview.changes.length === 1 ? "alteração indicada" : "alterações indicadas"}. {preview.protectedCount}{" "}
                {preview.protectedCount === 1 ? "horário protegido" : "horários protegidos"}.
              </p>
              {preview.blockedReason && (
                <p role="alert" className={textStyles.errorText}>
                  {preview.blockedReason}
                </p>
              )}
              {!preview.changes.length && !preview.blockedReason && <p>Nenhum horário precisa ser alterado por esta ação.</p>}
              {preview.changes.length > 0 && (
                <>
                  {preview.changes.length > sampleSize && (
                    <p>
                      Mostrando {sampleSize} de {preview.changes.length} alterações. A confirmação vale para a prévia inteira.
                    </p>
                  )}
                  <ul className={local.rows}>
                    {preview.changes.slice(0, sampleSize).map(({ code, nextCode, markings }) => (
                      <li key={code} className={local.row}>
                        <strong>{markings.join(" · ")}</strong>
                        <p>
                          Código atual: {code}. {nextCode === null ? "Exclusão proposta." : `Novo código: ${nextCode}.`}
                        </p>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {preview.changes.length > 0 && !preview.blockedReason && (
                <>
                  <p>
                    {removal
                      ? "Não foi encontrado uso no PerfectUtilitares. Isso não confirma se os horários são usados em outro sistema."
                      : "Os códigos da prévia podem mudar. Confira se algum deles já foi usado em outro sistema antes de confirmar."}
                  </p>
                  <label className={formStyles.check}>
                    <input
                      type="checkbox"
                      className={formStyles.checkInput}
                      checked={confirmed}
                      disabled={busy}
                      onChange={event => setConfirmed(event.target.checked)}
                    />
                    <span>
                      {removal
                        ? "Conferi a quantidade e autorizo a exclusão dos horários indicados."
                        : "Conferi a quantidade e autorizo as alterações de código indicadas."}
                    </span>
                  </label>
                  <div className={layoutStyles.actions}>
                    <button type="button" className={primaryClass} disabled={busy || !confirmed} onClick={() => void apply()}>
                      {removal ? "Confirmar exclusão" : "Confirmar alteração de códigos"}
                    </button>
                    <button type="button" className={buttonClass} disabled={busy} onClick={reset}>
                      Cancelar prévia
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
          {notice && <p role="status">{notice}</p>}
        </>
      )}
    </details>
  );
}
