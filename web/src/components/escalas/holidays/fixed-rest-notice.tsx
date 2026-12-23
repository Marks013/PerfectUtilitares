import type { FixedRestChanges, FixedRestSummary } from "@/lib/escalas/rest/fixed-rest-summary";
import styles from "../escalas.module.css";

const groups = (items: FixedRestSummary["byRole"]) =>
  items.map(item => `${item.name}: ${item.people}${item.holiday ? ` (${item.holiday} em feriado)` : ""}`).join(" · ");

/** Informational only. It never blocks an import or a publication; the administrator keeps control of fixed rest. */
export function FixedRestNotice({ summary, changes, heading }: { summary: FixedRestSummary | FixedRestChanges; changes?: boolean; heading: string }) {
  if (!summary.people) return null;
  const list = "changes" in summary ? summary : undefined;
  return (
    <details className={styles.disclosure}>
      <summary className={styles.disclosureTrigger}>
        {heading} ({summary.people})
      </summary>
      <p className={styles.muted}>
        Somente informativo: nada é bloqueado e o controle das folgas fixas continua com a administração.
        {summary.holidayPeople ? ` Folgas em feriado: ${summary.holidayPeople} ${summary.holidayPeople === 1 ? "pessoa" : "pessoas"}.` : ""}
      </p>
      <p className={styles.muted}>Por cargo — {groups(summary.byRole)}</p>
      <p className={styles.muted}>Por setor — {groups(summary.bySector)}</p>
      {changes && list && (
        <ul className={styles.workbookList}>
          {list.changes.map(item => (
            <li key={item.registration}>
              {item.registration} - {item.name} ({item.role}, {item.sector}): {item.previousDays.join(" e ") || "sem folga fixa"} →{" "}
              {item.days.join(" e ") || "sem folga fixa"}
              {item.holidayStanding !== item.previousHolidayStanding
                ? item.holidayStanding
                  ? " · folga em feriado liberada"
                  : " · folga em feriado retirada"
                : ""}
              {item.holidayRestDays !== item.previousHolidayRestDays
                ? ` · dias de folga em feriado: ${item.previousHolidayRestDays} → ${item.holidayRestDays}`
                : ""}
            </li>
          ))}
          {list.truncated ? <li>E mais {list.truncated} pessoas.</li> : null}
        </ul>
      )}
    </details>
  );
}
