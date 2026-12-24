import workbookStyles from "./workbook-import.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

/** O que dizer depois de aplicar a planilha: confirmação e quem não veio nela. */
export function WorkbookApplied({ leftOut }: { leftOut: string[] }) {
  return (
    <>
      <p className={`${feedbackStyles.feedback} ${feedbackStyles.feedbackSuccess}`} role="status">
        Planilha aplicada ao rascunho.
      </p>
      {leftOut.length > 0 && (
        <div className={layoutStyles.stackSmall} role="status">
          <p>
            <strong>{leftOut.length === 1 ? "1 colaborador não veio na planilha." : `${leftOut.length} colaboradores não vieram na planilha.`}</strong> As
            folgas e os horários dessas pessoas ficaram como estavam, inclusive folgas sugeridas pelo sistema. Confira cada uma na grade.
          </p>
          <ul className={workbookStyles.workbookList}>
            {leftOut.slice(0, 30).map(title => (
              <li key={title}>{title}</li>
            ))}
          </ul>
          {leftOut.length > 30 && <p className={textStyles.muted}>E mais {leftOut.length - 30}.</p>}
        </div>
      )}
    </>
  );
}
