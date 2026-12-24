import { TriangleAlert } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import type { ScheduleWorkbookConflict, ScheduleWorkbookDiagnostics, ScheduleWorkbookPreview } from "@/lib/escalas/workbook/schedule-workbook-contracts";
import workbookStyles from "./workbook-import.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { displayDate } from "../workspace/workspace-model";
import { CopyWorkbookErrors } from "./schedule-workbook-copy";
import { linePerson, WorkbookDiagnosticsDetails, WorkbookIssueDetails } from "./schedule-workbook-diagnostics";
import type { ImportError } from "./schedule-workbook-model";
import flow from "./import-flow.module.css";

const errorCategories = [
  { title: "Dados da planilha", sources: ["FILE"] },
  { title: "Regras da escala", sources: ["RULE"] },
  { title: "Marcações já salvas", sources: ["DRAFT", "HISTORY"] },
] as const satisfies ReadonlyArray<{ title: string; sources: readonly ScheduleWorkbookConflict["source"][] }>;

function separateWorkbookErrors({ general, issues }: ScheduleWorkbookDiagnostics) {
  return errorCategories.flatMap(({ title, sources }) => {
    const belongs = (source: ScheduleWorkbookConflict["source"]) => sources.some(item => item === source);
    const overall = general?.filter(check => belongs(check.source));
    const rows = issues.flatMap(issue => {
      if (!issue.checks?.length) return belongs(issue.source ?? "FILE") ? [issue] : [];
      const checks = issue.checks.filter(check => belongs(check.source));
      return checks.length ? [{ ...issue, checks }] : [];
    });
    return overall?.length || rows.length
      ? [{ title, diagnostics: { general: overall, issues: rows }, lines: new Set(rows.map(issue => issue.line)).size }]
      : [];
  });
}

export function WorkbookError({ id, message, diagnostics, focusAlert = true, children }: ImportError & { id?: string; children?: ReactNode }) {
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (focusAlert) alert.current?.focus();
  }, [focusAlert]);
  const first = diagnostics?.issues[0];
  const summarized =
    diagnostics?.issues.length === 1 && !diagnostics.general?.length && first && !first.checks?.length && message === `Linha ${first.line}: ${first.message}`
      ? first
      : undefined;
  const categories = !summarized && diagnostics ? separateWorkbookErrors(diagnostics) : [];
  const checkCount = (diagnostics?.general?.length ?? 0) + (diagnostics?.issues.reduce((count, issue) => count + (issue.checks?.length || 1), 0) ?? 0);
  return (
    <div className={`${feedbackStyles.feedback} ${feedbackStyles.feedbackError}`}>
      <div className={flow.errorHead}>
        <TriangleAlert size={20} aria-hidden="true" />
        <p id={id} ref={alert} className={workbookStyles.workbookErrorSummary} role="alert" tabIndex={-1}>
          {message}
        </p>
      </div>
      {summarized && linePerson(summarized) && (
        <p>
          <strong>
            Linha {summarized.line} · {linePerson(summarized)}
          </strong>
        </p>
      )}
      {summarized?.clock && <WorkbookIssueDetails issue={summarized} hideMessage />}
      {children}
      {diagnostics && <CopyWorkbookErrors key={message} heading={message} diagnostics={diagnostics} />}
      {categories.length > 0 && (
        <div className={layoutStyles.stackSmall}>
          <p className={textStyles.muted}>Corrija no Excel ou no LibreOffice e selecione o arquivo atualizado.</p>
          {categories.map(({ title, diagnostics, lines }, index) => (
            <details key={title} className={workbookStyles.workbookErrorCategory} open={!index || checkCount <= 4}>
              <summary className={disclosureStyles.disclosureTrigger}>
                {title}
                {lines > 0 && ` · ${lines} ${lines === 1 ? "linha" : "linhas"}`}
              </summary>
              <div>
                <WorkbookDiagnosticsDetails diagnostics={diagnostics} />
              </div>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}

export function WorkbookPublicationNotice({ diagnostics }: { diagnostics: ScheduleWorkbookDiagnostics }) {
  return (
    <div className={layoutStyles.stackSmall}>
      <p role="status">
        <strong>Pendências antes da aprovação interna.</strong> Você pode aplicar a planilha ao rascunho. Confira os itens abaixo antes de aprovar e publicar a
        escala.
      </p>
      <details className={disclosureStyles.disclosure}>
        <summary className={disclosureStyles.disclosureTrigger}>Ver dias, setores e ajustes pendentes</summary>
        <WorkbookDiagnosticsDetails diagnostics={diagnostics} />
      </details>
    </div>
  );
}

export function WorkbookMarkingNotice({
  diagnostics,
  heading = "Linhas sem marcações.",
  description = "Você pode aplicar a planilha ao rascunho.",
}: {
  diagnostics: ScheduleWorkbookDiagnostics;
  heading?: string;
  description?: string;
}) {
  const details = <WorkbookDiagnosticsDetails diagnostics={diagnostics} actionLabel="Como conferir." />;
  return (
    <div className={layoutStyles.stackSmall}>
      <p role="status">
        <strong>{heading}</strong> {description}
      </p>
      {diagnostics.issues.length > 4 ? (
        <details className={disclosureStyles.disclosure}>
          <summary className={disclosureStyles.disclosureTrigger}>Ver os avisos da planilha</summary>
          {details}
        </details>
      ) : (
        details
      )}
    </div>
  );
}

export function WorkbookRosterNotices({ absences, missingPeople }: { absences?: ScheduleWorkbookDiagnostics; missingPeople?: ScheduleWorkbookDiagnostics }) {
  return (
    <>
      {absences && (
        <WorkbookMarkingNotice
          diagnostics={absences}
          heading="Afastamentos para conferir."
          description="Os afastamentos já salvos serão preservados. Confira as diferenças abaixo."
        />
      )}
      {missingPeople && (
        <WorkbookMarkingNotice
          diagnostics={missingPeople}
          heading="Colaboradores que não vieram na planilha."
          description="As folgas e os horários dessas pessoas não vêm do arquivo: ficam como estavam no rascunho, inclusive folgas sugeridas pelo sistema. Confira cada uma na grade."
        />
      )}
    </>
  );
}

export function WorkbookPreviewPeriod({ dateRanges, legacyPrefix }: Pick<ScheduleWorkbookPreview, "dateRanges" | "legacyPrefix">) {
  return (
    <div role="status">
      <p className={textStyles.muted}>
        <strong>Dias da importação:</strong>{" "}
        {dateRanges.map(({ from, to }) => (from === to ? displayDate(from) : `${displayDate(from)} a ${displayDate(to)}`)).join(", ")}. A grade e os arquivos da
        filial mostrarão este recorte.
        {!legacyPrefix && " Os demais dias ficam no histórico."}
      </p>
      {legacyPrefix && (
        <p className={textStyles.muted}>
          <strong>Transição de dezembro</strong>
          <br />
          Ao aplicar, serão retiradas as marcações editáveis de 01/12/2026 a 12/12/2026 somente das pessoas importadas. Quem não está na planilha mantém suas
          marcações. Marcações a retirar <strong>{legacyPrefix.cleared}</strong>. Registros protegidos a manter <strong>{legacyPrefix.protected}</strong>.
          {legacyPrefix.untouched ? (
            <>
              {" "}
              Marcações de pessoas fora da planilha a manter <strong>{legacyPrefix.untouched}</strong>.
            </>
          ) : null}
        </p>
      )}
    </div>
  );
}
