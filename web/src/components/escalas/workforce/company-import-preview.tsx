import type { RefObject } from "react";
import { controlClass, Field } from "../controls";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { Fpre136MissingJourneys } from "../roster/fpre136-missing-journeys";
import importLayout from "../imports/import-layout.module.css";
import { ImportDiagnostics } from "../imports/import-diagnostics";
import type { WorkforceImportPreview, WorkforceEmployeeDetails } from "./workforce-panel-client";
import { EmployeeSexOptions, parseSex } from "./workforce-person-forms";
import { employeeDetailsKey, type ImportFields, type ImportReview } from "./company-import-model";

type PreviewProps = {
  ref: RefObject<HTMLDivElement | null>;
  review: ImportReview;
  matchedReview: ImportReview | undefined;
  currentReview: ImportReview | undefined;
  canApply: boolean;
  hasRemovalImpact: boolean;
  missingRegistrations: boolean;
  disabled: boolean;
  corrections: ImportFields["corrections"];
  employeeDetails: ImportFields["employeeDetails"];
  detailsForReview: NonNullable<WorkforceImportPreview["missingEmployeeDetails"]>;
  reviewButton: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onCorrection: (line: number, registration: string) => void;
  onDetails: (row: Pick<WorkforceEmployeeDetails, "branchCode" | "registration">, change: Pick<WorkforceEmployeeDetails, "activeFrom" | "sex">) => void;
};

/** What the reviewed file would change, and the data it still needs before the confirmation. */
export function CompanyImportPreview({
  ref,
  review,
  matchedReview,
  currentReview,
  canApply,
  hasRemovalImpact,
  missingRegistrations,
  disabled,
  corrections,
  employeeDetails,
  detailsForReview,
  reviewButton,
  onCancel,
  onCorrection,
  onDetails,
}: PreviewProps) {
  const missingJourneyCodes = matchedReview?.preview.missingJourneyCodes ?? [];
  const ignoredAttendanceRows = review?.purpose === "ABSENCES" ? (review.preview.ignoredAttendanceRows ?? 0) : 0;
  const unknownRows = review?.purpose === "ABSENCES" ? (review.preview.unknownRegistrationRows ?? []) : [];
  const ignoredRowCount = review?.purpose === "ABSENCES" ? (review.preview.ignoredRowCount ?? 0) : 0;
  const ignoredRows = review?.purpose === "ABSENCES" ? (review.preview.ignoredRows ?? []) : [];
  const demographicsWithoutMatch = review?.purpose === "DEMOGRAPHICS" && review.preview.matchedCount === 0;
  const missingDetails = matchedReview?.preview.missingEmployeeDetails ?? [];
  return (
    <div ref={ref} tabIndex={-1} className={feedbackStyles.feedback}>
      <h3 className={textStyles.sectionTitle}>Prévia da importação</h3>
      <p>
        Revisão {review.preview.revision} · {review.preview.rowCount} {review.preview.rowCount === 1 ? "registro" : "registros"}
        {review.preview.openRowCount !== undefined ? ` · ${review.preview.openRowCount} sem retorno` : ""}.
      </p>
      {missingJourneyCodes.length > 0 && (
        <Fpre136MissingJourneys
          key={review.sequence}
          missing={missingJourneyCodes}
          creatable={matchedReview?.preview.creatableJourneyCodes ?? []}
          disabled={disabled}
          onCancel={onCancel}
          reviewButton={reviewButton}
        />
      )}
      {demographicsWithoutMatch && (
        <ImportDiagnostics
          blocking
          diagnostics={[
            {
              message:
                "Nenhuma matrícula do relatório foi encontrada na mesma filial. Confira as filiais e matrículas na base de pessoal e exporte o FPRE129 novamente.",
            },
          ]}
        />
      )}
      <ImportDiagnostics
        diagnostics={[
          ...(unknownRows.length
            ? [
                {
                  message: `${unknownRows.length} ${unknownRows.length === 1 ? "linha ficou" : "linhas ficaram"} fora da importação porque a matrícula não está na Base Global: ${unknownRows
                    .slice(0, 20)
                    .map(row => `linha ${row.line} (matrícula ${row.registration})`)
                    .join(", ")}${unknownRows.length > 20 ? "…" : ""}. Cadastre a pessoa e importe o arquivo de novo se esses afastamentos forem necessários.`,
                },
              ]
            : []),
          ...(ignoredRowCount
            ? [
                {
                  message: `${ignoredRowCount} ${ignoredRowCount === 1 ? "linha ficou" : "linhas ficaram"} fora da importação por problema no arquivo: ${ignoredRows
                    .slice(0, 10)
                    .map(row => `linha ${row.line} (${row.message})`)
                    .join(
                      "; ",
                    )}${ignoredRowCount > 10 ? "…" : ""}. As demais linhas serão aplicadas. Corrija o arquivo e importe de novo se esses afastamentos forem necessários.`,
                },
              ]
            : []),
          ...(ignoredAttendanceRows
            ? [
                {
                  message: `${ignoredAttendanceRows} ${ignoredAttendanceRows === 1 ? "apontamento de falta ficou" : "apontamentos de falta ficaram"} fora da importação. O relatório não indica afastamento de dia inteiro nessas linhas.`,
                },
              ]
            : []),
          ...(review.purpose === "DEMOGRAPHICS" && !demographicsWithoutMatch && review.preview.unmatchedCount
            ? [
                {
                  message: `${review.preview.unmatchedCount} ${review.preview.unmatchedCount === 1 ? "registro não encontrou" : "registros não encontraram"} matrícula na mesma filial. Confira o cadastro se esperava atualizar essas pessoas.`,
                },
              ]
            : []),
        ]}
      />
      {review.preview.branchCodes?.length ? <p>Filiais no arquivo: {review.preview.branchCodes.join(", ")}.</p> : null}
      {review.purpose === "DEMOGRAPHICS" && review.preview.matchedCount !== undefined && (
        <p>
          {review.preview.matchedCount} encontrados na base · {review.preview.updatedCount ?? 0} a atualizar · {review.preview.unmatchedCount ?? 0} sem
          correspondência.
        </p>
      )}
      {review.preview.recordsByBranch?.length ? (
        <ul aria-label="Registros de afastamento por filial" className={layoutStyles.stackSmall}>
          {review.preview.recordsByBranch.map(impact => (
            <li key={impact.branchCode}>
              <strong>Filial {impact.branchCode}</strong>: {impact.rowCount} {impact.rowCount === 1 ? "registro" : "registros"}, {impact.openRowCount} sem
              retorno.
            </li>
          ))}
        </ul>
      ) : null}
      {review.preview.impactByBranch?.length ? (
        <ul aria-label="Impacto por filial" className={layoutStyles.stackSmall}>
          {review.preview.impactByBranch.map(impact => (
            <li key={impact.branchCode}>
              <strong>Filial {impact.branchCode}</strong>: {impact.added} inclusões, {impact.removed} saídas da lista, {impact.transferredIn} transferências
              recebidas, {impact.transferredOut} transferências enviadas, {impact.replacedAbsences} afastamentos substituídos.
            </li>
          ))}
        </ul>
      ) : null}
      {review.preview.missingRegistrations?.length ? (
        <div className={layoutStyles.formGrid}>
          {review.preview.missingRegistrations.map(row => (
            <Field
              key={row.line}
              label={`Matrícula da linha ${row.line}${row.name ? ` · ${row.name}` : ""}`}
              hint={row.branchCode ? `Filial ${row.branchCode}.` : undefined}
              error={!row.resolved && !corrections[row.line]?.trim() ? "Informe a matrícula oficial, incluindo os zeros à esquerda." : undefined}
            >
              {(id, a11y) => (
                <input
                  {...a11y}
                  id={id}
                  className={controlClass}
                  inputMode="numeric"
                  pattern="[0-9]{1,60}"
                  maxLength={60}
                  value={corrections[row.line] ?? ""}
                  disabled={disabled}
                  onChange={event => onCorrection(row.line, event.target.value)}
                />
              )}
            </Field>
          ))}
        </div>
      ) : null}
      {detailsForReview.length > 0 && (
        <div className={layoutStyles.stackSmall}>
          <h4 className={textStyles.sectionTitle}>{canApply ? "Dados cadastrais conferidos" : "Dados cadastrais pendentes"}</h4>
          <p className={textStyles.muted}>
            {canApply
              ? "Se alterar um campo, confira os dados novamente antes de importar."
              : "Preencha apenas os campos solicitados e confira os dados antes de confirmar a importação."}
          </p>
          {detailsForReview.map(row => {
            const key = employeeDetailsKey(row);
            const detail = employeeDetails[key];
            return (
              <fieldset key={key} className={`${layoutStyles.formGrid} ${importLayout.employeeFields}`} disabled={disabled}>
                <legend>
                  {row.name} · Filial {row.branchCode} · Matrícula {row.registration}
                </legend>
                {row.needsSex && (
                  <Field label="Sexo cadastral" error={!detail?.sex ? "Informe o sexo cadastral registrado no RH." : undefined}>
                    {(id, a11y) => (
                      <select
                        {...a11y}
                        id={id}
                        className={controlClass}
                        required
                        value={detail?.sex ?? ""}
                        onChange={event => onDetails(row, { sex: parseSex(event.target.value) })}
                      >
                        <EmployeeSexOptions />
                      </select>
                    )}
                  </Field>
                )}
                {row.needsAdmission && (
                  <Field label="Data de admissão" error={!detail?.activeFrom ? "Informe a data de admissão registrada no RH." : undefined}>
                    {(id, a11y) => (
                      <input
                        {...a11y}
                        id={id}
                        className={controlClass}
                        type="date"
                        min="1900-01-01"
                        max="2099-12-31"
                        required
                        value={detail?.activeFrom ?? ""}
                        onChange={event => onDetails(row, { activeFrom: event.target.value || undefined })}
                      />
                    )}
                  </Field>
                )}
              </fieldset>
            );
          })}
        </div>
      )}
      {!currentReview && <p role="status">Os dados mudaram. Clique em Conferir arquivo para atualizar a prévia.</p>}
      {currentReview && missingRegistrations && (
        <p role="status">Preencha as matrículas oficiais nas linhas indicadas, incluindo os zeros à esquerda, e confira novamente.</p>
      )}
      {currentReview &&
        !review.preview.changed &&
        !demographicsWithoutMatch &&
        !missingDetails.length &&
        !missingRegistrations &&
        !missingJourneyCodes.length && <p>Nenhuma alteração encontrada.</p>}
      {!hasRemovalImpact && <p role="alert">Não foi possível listar quem sairia da equipe em cada filial. Confira novamente antes de confirmar.</p>}
    </div>
  );
}
