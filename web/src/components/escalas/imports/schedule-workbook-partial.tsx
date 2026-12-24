"use client";

import type { ReactNode } from "react";
import { buttonClass, primaryClass } from "../controls";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

type Props = {
  /** Linhas com problema que a conferência encontrou. Sem linhas, não há o que importar parcialmente. */
  problemLines: number;
  partial: boolean;
  disabled: boolean;
  onPartial: () => void;
  onCancel: () => void;
};

/** Escolha depois de uma conferência com erros: importar só as linhas corretas ou cancelar. */
export function WorkbookPartialChoice({ problemLines, partial, disabled, onPartial, onCancel }: Props) {
  const offer = problemLines > 0 && !partial;
  return (
    <section className={layoutStyles.stackSmall} aria-label="O que fazer com as linhas com erro">
      <p className={textStyles.muted}>
        {!offer
          ? "Não há linhas corretas para importar sozinhas. Corrija o arquivo no Excel e confira de novo, ou cancele."
          : `${problemLines === 1 ? "1 linha tem erro" : `${problemLines} linhas têm erro`}. Você pode importar só as linhas corretas: as linhas com erro ficam como estão no rascunho, sem nenhuma alteração.`}
      </p>
      <div className={layoutStyles.actions}>
        {offer && (
          <button type="button" className={primaryClass} disabled={disabled} onClick={onPartial}>
            Importar só as linhas corretas
          </button>
        )}
        <button type="button" className={buttonClass} disabled={disabled} onClick={onCancel}>
          Cancelar importação
        </button>
      </div>
    </section>
  );
}

/** Linhas deixadas de fora numa importação parcial, mostradas sempre abertas na prévia. */
export function WorkbookIgnoredRows({ lines, children }: { lines: number; children: ReactNode }) {
  return (
    <section className={`${feedbackStyles.feedbackError} ${feedbackStyles.feedback}`} aria-label="Linhas que ficarão de fora">
      <p role="status">
        <strong>{lines === 1 ? "1 linha não será importada." : `${lines} linhas não serão importadas.`}</strong> Elas continuam como estão no rascunho. Corrija
        no Excel e importe de novo só essas linhas.
      </p>
      {children}
    </section>
  );
}

/** Filtro ou linha oculta no Excel importa só parte da equipe: avisa, sem impedir aplicar. */
export function WorkbookHiddenRowsNotice({ rows, sectors = [] }: { rows: number; sectors?: string[] }) {
  return (
    <section className={feedbackStyles.feedback} data-tone="warning" aria-label="Aviso de planilha filtrada">
      <p role="status">
        <strong>
          A planilha está com filtro ou linhas ocultas: {rows === 1 ? "1 colaborador não será importado." : `${rows} colaboradores não serão importados.`}
        </strong>
      </p>
      {sectors.length > 0 && (
        <p>
          {sectors.length === 1 ? "Setor com linhas ocultas" : "Setores com linhas ocultas"}: <bdi>{sectors.join(", ")}</bdi>.
        </p>
      )}
      <p>Para importar todos, limpe o filtro ou reexiba as linhas no Excel, salve e confira de novo. Se quer importar só o que está visível, pode aplicar.</p>
    </section>
  );
}
