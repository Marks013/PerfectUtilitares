import type { ReactNode } from "react";
import styles from "./legal-page.module.css";

export function LegalPage({
  eyebrow,
  title,
  summary,
  updatedAt,
  children,
}: {
  eyebrow: string;
  title: string;
  summary: string;
  updatedAt: string;
  children: ReactNode;
}) {
  return (
    <article className={styles.document}>
      <header className={styles.heading}>
        <p className={styles.category}>{eyebrow}</p>
        <h1 className={styles.title}>
          {title}
        </h1>
        <p className={styles.summary}>
          {summary}
        </p>
        <p className="mt-4 text-xs font-semibold text-[color:var(--app-muted)]">
          Última atualização: {updatedAt}
        </p>
      </header>
      <div className={`legal-content ${styles.content}`}>{children}</div>
    </article>
  );
}
