import { Check } from "../controls";
import layoutStyles from "../styles/layout.module.css";
import type { WorkforceImportPurpose } from "./workforce-panel-client";
import type { ImportFields, ImportReview } from "./company-import-model";
import { Button } from "@/components/ui/button";

type ConfirmationProps = {
  purpose: WorkforceImportPurpose;
  currentReview: ImportReview | undefined;
  requiresRemovals: boolean;
  disabled: boolean;
  confirmed: boolean;
  confirmedRemovals: boolean;
  dismissalDays: ImportFields["dismissalDays"];
  onConfirmed: (value: boolean) => void;
  onConfirmedRemovals: (value: boolean) => void;
  onDismissalDay: (registration: string, day: string) => void;
  onApply: () => void;
};

/** Last check before writing: what changes, who leaves the team and the explicit confirmations. */
export function CompanyImportConfirmation({
  purpose,
  currentReview,
  requiresRemovals,
  disabled,
  confirmed,
  confirmedRemovals,
  dismissalDays,
  onConfirmed,
  onConfirmedRemovals,
  onDismissalDay,
  onApply,
}: ConfirmationProps) {
  return (
    <div className={layoutStyles.stackSmall}>
      <Check label="Conferi a prévia e confirmo as mudanças na base de pessoal." checked={confirmed} onChange={onConfirmed} disabled={disabled} />
      {Boolean(currentReview?.preview.roleSectorChanges?.length) && (
        <div className={layoutStyles.stackSmall}>
          <p>Mudaram de cargo ou setor (valem a partir desta importação):</p>
          <ul>
            {currentReview?.preview.roleSectorChanges?.map(change => (
              <li key={`${change.branchCode}:${change.registration}`}>
                {change.registration} - {change.name} (filial {change.branchCode}): {change.before.sector || "sem setor"} / {change.before.role || "sem cargo"}{" "}
                → {change.after.sector} / {change.after.role}
              </li>
            ))}
          </ul>
        </div>
      )}
      {Boolean(currentReview?.preview.partialFileBranches?.length) && (
        <p role="alert">
          Atenção: o arquivo parece trazer só parte {currentReview?.preview.partialFileBranches?.length === 1 ? "da filial" : "das filiais"}{" "}
          {currentReview?.preview.partialFileBranches
            ?.map(branch => `${branch.branchCode} (${branch.removed} de ${branch.listedBefore} pessoas ficariam de fora)`)
            .join("; ")}
          . Confira se o FPRE136 foi exportado com todos os setores antes de confirmar as saídas.
        </p>
      )}
      {requiresRemovals && Boolean(currentReview?.preview.removedPeople?.length) && (
        <div className={layoutStyles.stackSmall}>
          <p>
            Estas pessoas não estão no arquivo novo. Elas serão desligadas e saem das próximas escalas; o histórico é mantido. Ajuste o último dia de cada uma,
            se precisar.
          </p>
          <ul>
            {currentReview?.preview.removedPeople?.map(person => (
              <li key={`${person.branchCode}:${person.registration}`}>
                <label>
                  {person.registration} - {person.name} (filial {person.branchCode}) · último dia{" "}
                  <input
                    type="date"
                    name="dismissal-last-day"
                    min={person.activeFrom}
                    disabled={disabled}
                    value={dismissalDays[person.registration] ?? person.suggestedLastDay}
                    onChange={event => onDismissalDay(person.registration, event.target.value)}
                  />
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}
      {requiresRemovals && (
        <Check
          label="Confirmo também as saídas da equipe indicadas por filial."
          checked={confirmedRemovals}
          onChange={onConfirmedRemovals}
          disabled={disabled}
        />
      )}
      <div className={layoutStyles.actions}>
        <Button type="button" variant="primary" disabled={disabled || !confirmed || (requiresRemovals && !confirmedRemovals)} onClick={onApply}>
          {purpose === "EMPLOYEES" ? "Importar todas as filiais do arquivo" : "Confirmar importação"}
        </Button>
      </div>
    </div>
  );
}
