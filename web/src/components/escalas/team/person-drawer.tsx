"use client";

import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { buttonClass } from "../controls";
import styles from "./person-drawer.module.css";

export const TEAM_DRAWER_ID = "escala-team-drawer";
export type PersonTab = "record" | "clock" | "absences" | "settings" | "dismissal";

/** Ficha lateral de uma pessoa. As abas já visitadas continuam montadas para não perder o que foi digitado. */
export function PersonDrawer({
  title,
  subtitle,
  tabs,
  active,
  onTab,
  onClose,
}: {
  title: string;
  subtitle?: string;
  tabs: { id: PersonTab; label: string; content: () => ReactNode }[];
  active: PersonTab;
  onTab: (tab: PersonTab) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [visited, setVisited] = useState<ReadonlySet<PersonTab>>(() => new Set([active]));
  if (!visited.has(active)) setVisited(new Set([...visited, active]));
  // Antes dos efeitos do conteúdo, para o foco que a ficha pede não ser trocado pelo showModal().
  useLayoutEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      id={TEAM_DRAWER_ID}
      className={styles.drawer}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClose={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <header className={styles.header}>
        <div>
          <h2 id={titleId} className={styles.title}>
            {title}
          </h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        <button type="button" className={buttonClass} onClick={onClose}>
          Fechar
        </button>
      </header>
      {tabs.length > 1 && (
        <nav className={styles.tabs} aria-label="Assuntos da pessoa">
          {tabs.map(tab => (
            <button key={tab.id} type="button" className={buttonClass} aria-pressed={tab.id === active} onClick={() => onTab(tab.id)}>
              {tab.label}
            </button>
          ))}
        </nav>
      )}
      {tabs
        .filter(tab => tab.id === active || visited.has(tab.id))
        .map(tab => (
          <div key={tab.id} hidden={tab.id !== active} className={styles.body}>
            {tab.content()}
          </div>
        ))}
    </dialog>
  );
}
