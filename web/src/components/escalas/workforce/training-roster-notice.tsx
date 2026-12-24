import { escalaDuration } from "@/lib/escalas/dates";
import type { EscalaInput, EscalaTrainingTransfer } from "@/lib/escalas/types";
import { panelClass } from "../controls";
import shiftsStyles from "../roster/shift-summary.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { TrainingTransferManagement } from "./training-transfer-management";
import type { WorkforceTrainingStatus } from "./workforce-training-preview";

const formatDate = (date: string) => date.split("-").reverse().join("/");
const dayLabels: Record<EscalaTrainingTransfer["days"][number]["kind"], string> = {
  WORK: "Trabalho",
  DUTY: "Trabalho sem horário fixo (ENC)",
  OFF: "Folga",
  HOLIDAY: "Feriado",
};

function TrainingPeriod({ link }: { link: EscalaTrainingTransfer }) {
  return (
    <>
      Período: <time dateTime={link.startDate}>{formatDate(link.startDate)}</time> a <time dateTime={link.endDate}>{formatDate(link.endDate)}</time>, incluindo
      o último dia.
    </>
  );
}

function TrainingDays({ days }: Pick<EscalaTrainingTransfer, "days">) {
  return (
    <ul className="list-disc pl-5">
      {[...days]
        .sort((left, right) => left.date.localeCompare(right.date))
        .map(day => (
          <li key={day.date}>
            <time dateTime={day.date}>{formatDate(day.date)}</time> · {day.kind === "WORK" ? "Treinamento" : dayLabels[day.kind]}
            {day.clockLabel ? <> · {day.clockLabel}</> : null}
            {day.paidMinutes !== undefined ? <> · {escalaDuration(day.paidMinutes)} de trabalho</> : null}
          </li>
        ))}
    </ul>
  );
}

export function TrainingRosterNotice({
  input,
  canManage = false,
  disabled = false,
  onTrainingStatus,
}: {
  input: EscalaInput;
  canManage?: boolean;
  disabled?: boolean;
  onTrainingStatus?: (status: WorkforceTrainingStatus) => void;
}) {
  const links = input.trainingTransfers ?? [];
  if (!links.length) return null;
  const incoming = links.filter(link => link.direction === "INBOUND");
  const outgoing = links.filter(link => link.direction === "OUTBOUND");
  const management = (link: EscalaTrainingTransfer) =>
    canManage && (
      <TrainingTransferManagement
        command={{
          transferId: link.id,
          registration: link.registration,
          startDate: link.startDate,
          endDate: link.endDate,
          branchCode: link.direction === "OUTBOUND" ? input.branchCode : link.peerBranchCode,
          destinationBranchCode: link.direction === "OUTBOUND" ? link.peerBranchCode : input.branchCode,
        }}
        employeeName={link.employeeName}
        disabled={disabled}
        onStatus={onTrainingStatus}
      />
    );

  return (
    <section aria-label="Realocações para treinamento" className={`${panelClass} ${layoutStyles.stackSmall}`}>
      <h3 className={textStyles.sectionTitle}>Realocações para treinamento</h3>
      <p className={textStyles.muted}>
        {canManage
          ? "Use Gerenciar realocação para conferir alterações nos rascunhos das duas filiais."
          : "Marcações vinculadas, somente para consulta. A edição regular da grade não altera esses dias."}{" "}
        No destino, o treinamento conta para a jornada e os descansos, mas não para a cobertura mínima do setor.
      </p>
      {incoming.length > 0 && (
        <div className={layoutStyles.stackSmall}>
          <h4 className={formStyles.fieldLabel}>Em treinamento nesta filial</h4>
          <ul className={shiftsStyles.teamList} aria-label="Pessoas em treinamento nesta filial">
            {incoming.map(link => (
              <li key={`${link.id}:${link.peerWorkspaceId}`} className={shiftsStyles.shiftRow}>
                <div className={shiftsStyles.teamIdentity}>
                  <p>
                    <strong>{link.employeeName}</strong> · matrícula {link.registration}
                  </p>
                  <p>
                    Filial de origem: {link.peerBranchCode}. <TrainingPeriod link={link} />
                  </p>
                </div>
                <details>
                  <summary className={disclosureStyles.disclosureTrigger}>Dias e horários de treinamento de {link.employeeName}</summary>
                  <TrainingDays days={link.days} />
                </details>
                {management(link)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {outgoing.map(link => (
        <details key={`${link.id}:${link.peerWorkspaceId}`} className={disclosureStyles.disclosure}>
          <summary className={disclosureStyles.disclosureTrigger}>
            Enviado para treinamento · {link.employeeName} · matrícula {link.registration}
          </summary>
          <div className={layoutStyles.stackSmall}>
            <p>
              Filial de origem: {input.branchCode}. Filial de destino: {link.peerBranchCode}.
            </p>
            <p>
              <TrainingPeriod link={link} />
            </p>
            <TrainingDays days={link.days} />
            {management(link)}
          </div>
        </details>
      ))}
    </section>
  );
}
