import type { ReactNode } from "react";

/** Renderização estática não abre seções; este substituto monta o conteúdo para conferir o texto. */
export function LazyDetails({ summary, children }: { summary: ReactNode; children: () => ReactNode }) {
  return (
    <details>
      <summary>{summary}</summary>
      {children()}
    </details>
  );
}
