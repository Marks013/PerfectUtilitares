"use client";

import { type ReactNode, useState } from "react";
import styles from "./person-drawer.module.css";
import { Button } from "@/components/ui/button";
import { SideSheet } from "@/components/ui/dialog";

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
  const [visited, setVisited] = useState<ReadonlySet<PersonTab>>(() => new Set([active]));
  if (!visited.has(active)) setVisited(new Set([...visited, active]));
  return (
    <SideSheet
      id={TEAM_DRAWER_ID}
      title={title}
      subtitle={subtitle}
      onEscape={onClose}
      onClose={onClose}
      action={
        <Button type="button" onClick={onClose}>
          Fechar
        </Button>
      }
    >
      {tabs.length > 1 && (
        <nav className={styles.tabs} aria-label="Assuntos da pessoa">
          {tabs.map(tab => (
            <Button key={tab.id} type="button" aria-pressed={tab.id === active} onClick={() => onTab(tab.id)}>
              {tab.label}
            </Button>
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
    </SideSheet>
  );
}
