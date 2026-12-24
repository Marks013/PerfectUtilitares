import type { ScheduleWorkbookPreview } from "@/lib/escalas/workbook/schedule-workbook-contracts";
import { Check } from "../controls";
import workbookStyles from "./workbook-import.module.css";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

const shown = (value: string) => value || "sem informação";

/**
 * Cargo ou setor da planilha diferentes do cadastro. A planilha é a fonte, mas só o administrador atualiza o cadastro,
 * e somente se marcar a confirmação. Sem ela, a importação segue e o cadastro fica como está.
 */
export function WorkbookIdentityReview({
  identity,
  confirmed,
  disabled,
  onChange,
}: {
  identity: NonNullable<ScheduleWorkbookPreview["identityChanges"]>;
  confirmed: boolean;
  disabled: boolean;
  onChange: (confirmed: boolean) => void;
}) {
  const { people, canConfirm } = identity;
  return (
    <div className={layoutStyles.stackSmall}>
      <p className={formStyles.fieldLabel}>Cargo ou setor diferentes do cadastro ({people.length})</p>
      <ul className={workbookStyles.workbookList}>
        {people.map(({ line, registration, name, before, after }) => (
          <li key={registration}>
            Linha {line}, {name} (matrícula {registration}):
            {before.sector !== after.sector ? ` setor ${shown(before.sector)} → ${shown(after.sector)}` : ""}
            {before.sector !== after.sector && before.role !== after.role ? " ·" : ""}
            {before.role !== after.role ? ` cargo ${shown(before.role)} → ${shown(after.role)}` : ""}
          </li>
        ))}
      </ul>
      {canConfirm ? (
        <Check label="Atualizar cargo e setor no cadastro com os valores da planilha" checked={confirmed} disabled={disabled} onChange={onChange} />
      ) : (
        <p className={textStyles.muted}>
          Peça a um administrador para atualizar o cadastro. Sem essa confirmação, a planilha é aplicada e o cargo e o setor continuam como estão.
        </p>
      )}
      {canConfirm && (
        <p className={textStyles.muted}>
          Sem marcar, a planilha é aplicada e o cadastro não muda. Transferência de filial não é feita por aqui: use o FPRE136.
        </p>
      )}
    </div>
  );
}
