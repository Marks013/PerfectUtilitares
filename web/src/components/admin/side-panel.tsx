"use client";

import type { ReactNode } from "react";
import { SideSheet } from "@/components/ui/dialog";
import styles from "./side-panel.module.css";
import { Button } from "@/components/ui/button";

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
  return (
    <SideSheet
      title={title}
      subtitle={subtitle}
      restoreFocus
      onEscape={() => {
        if (!locked) onClose();
      }}
      onClose={element => {
        if (locked) element.showModal();
        else onClose();
      }}
      action={
        <Button variant="plain" type="button" className={styles.close} disabled={locked} onClick={onClose}>
          Fechar
        </Button>
      }
    >
      <div className={styles.body}>{children}</div>
    </SideSheet>
  );
}
