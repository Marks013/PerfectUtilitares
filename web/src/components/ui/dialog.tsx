"use client";

import { type ComponentProps, type ReactNode, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef } from "react";
import styles from "./dialog.module.css";

type DialogProps = Omit<ComponentProps<"dialog">, "onClose"> & {
  /** Abre como modal assim que entra na tela. */
  openOnMount?: boolean;
  /** Ao sair da tela já fechado, devolve o foco a quem estava com ele antes de abrir. */
  restoreFocus?: boolean;
  /** Quando informado, Esc não fecha sozinho: quem usa o diálogo decide o que fazer. */
  onEscape?: () => void;
  /** Chamado quando este diálogo fecha; fechamentos de elementos internos são ignorados. */
  onClose?: (dialog: HTMLDialogElement) => void;
};

/** Cartão centralizado usado pelas confirmações. */
export const dialogCardClass =
  "m-auto w-[calc(100%_-_2rem)] max-w-lg app-radius-lg border border-app-border bg-app-surface p-6 text-app-fg backdrop:bg-black/50";

/** Diálogo modal nativo do sistema: foco preso, Esc e rótulos ficam por conta do navegador. */
export function Dialog({ ref, openOnMount = false, restoreFocus = false, onEscape, onClose, onCancel, ...props }: DialogProps) {
  const element = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  useImperativeHandle(ref, () => element.current as HTMLDialogElement, []);
  // Antes dos efeitos de quem usa, para o foco pedido pelo conteúdo não ser trocado pelo showModal().
  useLayoutEffect(() => {
    if (restoreFocus) opener.current ??= document.activeElement;
    if (openOnMount && element.current && !element.current.open) element.current.showModal();
  }, [openOnMount, restoreFocus]);
  useEffect(
    () => () => {
      const target = opener.current;
      if (!element.current?.open && target instanceof HTMLElement && target.isConnected) target.focus();
    },
    [],
  );
  return (
    <dialog
      {...props}
      ref={element}
      onCancel={event => {
        onCancel?.(event);
        if (!onEscape || event.target !== event.currentTarget) return;
        event.preventDefault();
        onEscape();
      }}
      onClose={event => {
        if (event.target === event.currentTarget) onClose?.(event.currentTarget);
      }}
    />
  );
}

/** Painel lateral: abre ao entrar na tela, com cabeçalho e título que rotulam o diálogo. */
export function SideSheet({
  title,
  subtitle,
  action,
  children,
  ...props
}: Omit<DialogProps, "title" | "openOnMount" | "className" | "aria-labelledby"> & { title: string; subtitle?: string; action: ReactNode }) {
  const titleId = useId();
  return (
    <Dialog {...props} openOnMount className={styles.sheet} aria-labelledby={titleId}>
      <header className={styles.header}>
        <div>
          <h2 id={titleId} className={styles.title}>
            {title}
          </h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        {action}
      </header>
      {children}
    </Dialog>
  );
}
