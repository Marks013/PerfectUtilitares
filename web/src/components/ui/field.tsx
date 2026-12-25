import { cloneElement, isValidElement, useId, type AriaAttributes, type ComponentProps, type ReactNode } from "react";
import styles from "./field.module.css";

/** Campo com rótulo, ajuda e erro ligados ao controle por `htmlFor` e `aria-describedby`. */
export function Field({
  label,
  children,
  hint,
  error,
  id: fixedId,
}: {
  label: string;
  children: (id: string, accessibility: Pick<AriaAttributes, "aria-describedby" | "aria-invalid">) => ReactNode;
  hint?: string;
  error?: string;
  /** Só para quem já referencia o controle por um id próprio. */
  id?: string;
}) {
  const generatedId = useId();
  const id = fixedId ?? generatedId;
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
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      {described}
      {hint && (
        <p id={`${id}-hint`} className={styles.fieldHint}>
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className={styles.fieldError}>
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Caixa de seleção (ou de opção) com o rótulo clicável.
 * `input` leva o que mais o controle precisar, como `type="radio"`, `name` ou o registro do formulário.
 * O texto vem em `label`; quem já tinha o texto solto ao lado da caixa usa `children`, que não ganha um `span`.
 */
export function Check({
  label,
  checked,
  onChange,
  disabled = false,
  input,
  children,
}: {
  label?: ReactNode;
  children?: ReactNode;
  checked?: boolean;
  onChange?: (checked: boolean) => void;
  disabled?: boolean;
  input?: ComponentProps<"input">;
}) {
  return (
    <label className={styles.check}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onChange && (event => onChange(event.target.checked))}
        className={styles.checkInput}
        {...input}
      />
      {label === undefined ? children : <span>{label}</span>}
    </label>
  );
}

/** Rótulo que envolve o próprio controle, como nos formulários administrativos. */
export function LabelField({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: o controle é passado como filho e fica dentro do rótulo.
    <label className={className ? `block text-sm font-medium app-text ${className}` : "block text-sm font-medium app-text"}>
      {label}
      {children}
    </label>
  );
}
