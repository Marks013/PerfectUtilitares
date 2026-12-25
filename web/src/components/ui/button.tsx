import type { ComponentProps } from "react";
import { secondaryButtonClass } from "./classes";
import styles from "./button.module.css";

/**
 * Aparências de botão do sistema.
 * - default e primary: contorno e preenchido do sistema de escalas ("ui-button" é o gancho que outros módulos usam para ajustar o botão no contexto deles);
 * - secondary: contorno discreto das telas de pessoal e Jornada;
 * - action: preenchido das telas administrativas;
 * - plain: sem aparência própria, para botões desenhados pelo módulo da tela (a classe vem toda de quem usa).
 */
const variants = {
  default: `${styles.button} ui-button`,
  primary: `${styles.button} ui-button ${styles.primaryAction}`,
  secondary: secondaryButtonClass,
  action:
    "inline-flex items-center justify-center gap-2 app-radius-md app-action-fill px-4 py-2 text-sm font-medium text-white app-hover-action disabled:opacity-60",
  plain: "",
} as const;

export type ButtonVariant = keyof typeof variants;

/** Classes de uma aparência, para links e outros elementos que se parecem com botão. */
export function buttonStyle(variant: ButtonVariant = "default", className?: string) {
  return [variants[variant], className].filter(Boolean).join(" ");
}

/** Botão nativo com a aparência do sistema. Mantém `type`, foco, rótulos e eventos de quem usa. */
export function Button({ variant, className, type, ...props }: ComponentProps<"button"> & { variant?: ButtonVariant }) {
  return <button type={type} className={buttonStyle(variant, className) || undefined} {...props} />;
}
