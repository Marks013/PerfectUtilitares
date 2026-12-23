import { escalaAbsenceReasonLabels, escalaAbsenceReasons, type EscalaAbsenceReason } from "@/lib/escalas/types";
import { controlClass, Field } from "../controls";

const ABSENCE_REASON_LABEL = "Motivo do afastamento";

/** O motivo é pedido em todo afastamento novo da Base Global. Ele define como o dia aparece na escala e nos relatórios. */
export function AbsenceReasonField({
  value,
  onChange,
  disabled,
}: {
  value: EscalaAbsenceReason | "";
  onChange: (value: EscalaAbsenceReason | "") => void;
  disabled?: boolean;
}) {
  return (
    <Field label={ABSENCE_REASON_LABEL}>
      {id => (
        <select
          id={id}
          className={controlClass}
          required
          value={value}
          disabled={disabled}
          onChange={event => onChange(event.target.value as EscalaAbsenceReason | "")}
        >
          <option value="">Escolha o motivo</option>
          {escalaAbsenceReasons.map(reason => (
            <option key={reason} value={reason}>
              {escalaAbsenceReasonLabels[reason]}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}
