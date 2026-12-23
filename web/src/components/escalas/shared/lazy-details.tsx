"use client";

import { type ReactNode, useState } from "react";
import styles from "../escalas.module.css";

/** Seção recolhida que só monta o conteúdo quando é aberta pela primeira vez. */
export function LazyDetails({
  summary,
  className,
  summaryClassName = styles.disclosureTrigger,
  children,
}: {
  summary: ReactNode;
  className?: string;
  summaryClassName?: string;
  children: () => ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  return (
    <details
      className={className}
      onToggle={event => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary className={summaryClassName}>{summary}</summary>
      {opened && children()}
    </details>
  );
}
