import { cloneElement, isValidElement, useId, type AriaAttributes, type ReactNode } from "react";
import buttonsStyles from "./styles/button.module.css";
import formStyles from "./styles/form.module.css";
import layoutStyles from "./styles/layout.module.css";
import textStyles from "./styles/text.module.css";

export const controlClass = formStyles.control;
// Os nomes "ui-*" são ganchos estáveis: regras de outros módulos os usam para ajustar estas peças no contexto delas.
export const buttonClass = `${buttonsStyles.button} ui-button`;
export const primaryClass = `${buttonClass} ${buttonsStyles.primaryAction}`;
export const panelClass = `${layoutStyles.panel} ui-panel`;

export function Field({
  label,
  children,
  hint,
  error,
}: {
  label: string;
  children: (id: string, accessibility: Pick<AriaAttributes, "aria-describedby" | "aria-invalid">) => ReactNode;
  hint?: string;
  error?: string;
}) {
  const id = useId();
  const description = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  const control = children(id, { "aria-describedby": description, "aria-invalid": error ? true : undefined });
  // Assim, campos que ainda não repassam o segundo argumento conservam a ajuda.
  const described =
    description && isValidElement<Pick<AriaAttributes, "aria-describedby" | "aria-invalid">>(control) && typeof control.type === "string"
      ? cloneElement(control, {
          "aria-describedby": [...new Set([control.props["aria-describedby"], description].filter(Boolean).join(" ").trim().split(/\s+/))].join(" "),
          ...(error ? { "aria-invalid": true } : {}),
        })
      : control;
  return (
    <div className={formStyles.field}>
      <label className={formStyles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      {described}
      {hint && (
        <p id={`${id}-hint`} className={formStyles.fieldHint}>
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className={textStyles.errorText}>
          {error}
        </p>
      )}
    </div>
  );
}

export function Check({
  label,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className={formStyles.check}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} className={formStyles.checkInput} />
      <span>{label}</span>
    </label>
  );
}
