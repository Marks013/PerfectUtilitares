import { escalaDuration } from "@/lib/escalas/dates";
import type { EscalaInput, EscalaTrainingTransfer } from "@/lib/escalas/types";
import styles from "./escalas.module.css";

const formatDate = (date: string) => date.split("-").reverse().join("/");
const dayLabels: Record<EscalaTrainingTransfer["days"][number]["kind"], string> = {
  WORK: "Trabalho", DUTY: "Trabalho sem horário fixo (ENC)", OFF: "Folga", HOLIDAY: "Feriado",
};

export function TrainingRosterNotice({ input }: { input: EscalaInput }) {
  const links = input.trainingTransfers ?? [];
  if (!links.length) return null;

  return <section aria-label="Realocações para treinamento" className={`${styles.panel} ${styles.stackSmall}`}>
    <h3 className={styles.sectionTitle}>Realocações para treinamento</h3>
    <p className={styles.muted}>Marcações vinculadas, somente para consulta. A edição regular da grade não altera esses dias.
      No destino, o treinamento conta para a jornada e os descansos, mas não para a cobertura mínima do setor.</p>
    {links.map(link => <details key={`${link.id}:${link.peerWorkspaceId}`} className={styles.disclosure}>
      <summary className={styles.disclosureTrigger}>
        {link.direction === "OUTBOUND" ? "Enviado para treinamento" : "Recebido para treinamento"} · {link.employeeName} · matrícula {link.registration}
      </summary>
      <div className={styles.stackSmall}>
        <p>Filial de origem: {link.direction === "OUTBOUND" ? input.branchCode : link.peerBranchCode}.{" "}
          Filial de destino: {link.direction === "INBOUND" ? input.branchCode : link.peerBranchCode}.</p>
        <p>Período: <time dateTime={link.startDate}>{formatDate(link.startDate)}</time> a{" "}
          <time dateTime={link.endDate}>{formatDate(link.endDate)}</time>, incluindo o último dia.</p>
        <ul className="list-disc pl-5">
          {[...link.days].sort((left, right) => left.date.localeCompare(right.date)).map(day => <li key={day.date}>
            <time dateTime={day.date}>{formatDate(day.date)}</time> · {day.kind === "WORK" ? "Treinamento" : dayLabels[day.kind]}
            {day.clockLabel ? <> · {day.clockLabel}</> : null}
            {day.paidMinutes !== undefined ? <> · {escalaDuration(day.paidMinutes)} de trabalho</> : null}
          </li>)}
        </ul>
      </div>
    </details>)}
  </section>;
}
