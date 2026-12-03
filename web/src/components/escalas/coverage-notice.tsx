import type { EscalaValidation } from "@/lib/escalas/types";
import { buttonClass } from "./controls";
import styles from "./escalas.module.css";

/** The notices describe the saved result. Coverage is calculated separately. */
export function EstimatedCoverageNotice({ validation, hasRoster, outdated = false, onReview }: {
  validation: EscalaValidation | null; hasRoster: boolean; outdated?: boolean; onReview: () => void;
}) {
  if (!hasRoster || outdated || !validation) return null;
  const gap = validation.issues.some(issue => issue.code === "ESTIMATED_COVERAGE_GAP");
  const missingEstimate = validation.issues.some(issue => issue.code === "COVERAGE_PENDING");
  const empty = validation.issues.filter(issue => issue.code === "ESTIMATED_SECTOR_EMPTY").length;
  if (!gap && !empty && !missingEstimate) return null;
  return <div className={styles.actions}>
    <div role="status" className={styles.muted}>
      {(gap || empty > 0) && <p>Há faixas com presença prevista abaixo da estimativa.{empty > 0
        ? ` Confira ${empty === 1 ? "a referência que ficou" : `as ${empty} referências que ficaram`} sem presença prevista.` : ""}</p>}
      {missingEstimate && <p>Algumas faixas estão sem estimativa de cobertura. A presença prevista vem da grade. As estimativas são calculadas automaticamente quando há dados suficientes.</p>}
    </div>
    <button type="button" className={buttonClass} onClick={onReview}>Ver setores e horários</button>
  </div>;
}
