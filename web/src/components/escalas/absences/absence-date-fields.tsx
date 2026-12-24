import { controlClass, Field } from "../controls";

export const ABSENCE_START_LABEL = "Início do afastamento";
export const ABSENCE_END_LABEL = "Último dia do afastamento";
export const ABSENCE_OPEN_ENDED_LABEL = "Sem data de retorno";

/** Datas de um afastamento. Um só texto e uma só estrutura para todos os formulários de afastamento. */
export function AbsenceDateFields({
  start,
  end,
  onStart,
  onEnd,
  disabled,
  startMin,
  startMax,
  endMin,
  endMax,
  startError,
  endError,
  required = true,
  endState = "enabled",
}: {
  start: string;
  end: string;
  onStart: (value: string) => void;
  onEnd: (value: string) => void;
  disabled?: boolean;
  startMin?: string;
  startMax?: string;
  endMin?: string;
  endMax?: string;
  startError?: string;
  endError?: string;
  required?: boolean /** "hidden" oculta o campo; "disabled" mantém e trava (afastamento sem data de retorno). */;
  endState?: "enabled" | "disabled" | "hidden";
}) {
  return (
    <>
      <Field label={ABSENCE_START_LABEL} error={startError}>
        {id => (
          <input
            id={id}
            type="date"
            className={controlClass}
            required={required}
            min={startMin}
            max={startMax}
            value={start}
            disabled={disabled}
            onChange={event => onStart(event.target.value)}
          />
        )}
      </Field>
      {endState !== "hidden" && (
        <Field label={ABSENCE_END_LABEL} error={endError}>
          {id => (
            <input
              id={id}
              type="date"
              className={controlClass}
              required={required && endState === "enabled"}
              min={endMin}
              max={endMax}
              value={endState === "disabled" ? "" : end}
              disabled={disabled || endState === "disabled"}
              onChange={event => onEnd(event.target.value)}
            />
          )}
        </Field>
      )}
    </>
  );
}
