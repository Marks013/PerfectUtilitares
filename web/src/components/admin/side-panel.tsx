"use client";

import { type ReactNode, useEffect, useId, useLayoutEffect, useRef } from "react";
import styles from "./side-panel.module.css";

/** Painel lateral das telas de administração: abre por cima da lista e devolve o foco ao fechar. */
export function SidePanel({
  title,
  subtitle,
  locked = false,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  /** Impede fechar enquanto há gravação ou edição pendente, para o resultado não se perder. */
  locked?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    opener.current ??= document.activeElement;
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);
  useEffect(
    () => () => {
      const target = opener.current;
      if (!dialog.current?.open && target instanceof HTMLElement && target.isConnected) target.focus();
    },
    [],
  );
  return (
    <dialog
      ref={dialog}
      className={styles.panel}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault();
        if (!locked) onClose();
      }}
      onClose={event => {
        if (event.target !== event.currentTarget) return;
        if (locked) event.currentTarget.showModal();
        else onClose();
      }}
    >
      <header className={styles.header}>
        <div>
          <h2 id={titleId} className={styles.title}>
            {title}
          </h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        <button type="button" className={styles.close} disabled={locked} onClick={onClose}>
          Fechar
        </button>
      </header>
      <div className={styles.body}>{children}</div>
    </dialog>
  );
}
