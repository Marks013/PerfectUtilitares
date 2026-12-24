import type { RefObject } from "react";
import type { ImportSyncPreview } from "@/lib/escalas/imports/import-sync-contracts";
import { controlClass, Field } from "../controls";
import type { DetailFields, EmployeeDetailRows, RegistrationRows, ReplacementFields } from "./import-replacement-model";
import local from "./import-replacement.module.css";

// Chamadas como função para que os campos continuem na árvore da própria sessão de importação.

export function renderRegistrationCorrections({
  registrationRef,
  registrationRows,
  registrations,
  preview,
  numericRegistration,
  disabled,
  pendingSave,
  busy,
  onRegistrationChange,
}: {
  registrationRef: RefObject<HTMLElement | null>;
  registrationRows: RegistrationRows;
  registrations: ReplacementFields["registrations"];
  preview: ImportSyncPreview | null;
  numericRegistration: boolean;
  disabled: boolean;
  pendingSave: boolean;
  busy: string;
  onRegistrationChange: (line: number, registration: string) => void;
}) {
  return (
    <section ref={registrationRef} aria-label="Matrículas do arquivo" className={local.registrations}>
      <h3>Matrículas ausentes no arquivo</h3>
      <p>
        Informe a matrícula oficial de cada pessoa, incluindo os zeros à esquerda. Se a pessoa já tem matrícula, mantenha o mesmo número, mesmo que tenha mudado
        de filial. Nenhuma matrícula será deduzida pelo nome.
      </p>
      <p>Confira a substituição novamente depois de preencher ou alterar um campo.</p>
      <div className={local.registrationFields}>
        {registrationRows.map(row => {
          const value = registrations[row.line] ?? "";
          const currentRow = preview?.missingRegistrations?.find(item => item.line === row.line);
          const blocker = preview?.blockers.find(item => item.line === row.line && (item.code === "SOURCE_IDENTITY" || item.code === "SOURCE_PARTIAL"));
          const fieldError =
            numericRegistration && value.trim() && !/^\d+$/.test(value.trim())
              ? "Informe somente números."
              : (blocker?.message ?? (currentRow && !currentRow.resolved ? "Informe a matrícula para conferir a substituição." : undefined));
          return (
            <Field
              key={row.line}
              label={`Matrícula — ${row.name} (linha ${row.line})`}
              hint={[row.sector, row.role].filter(Boolean).join(" · ") || undefined}
              error={fieldError}
            >
              {(id, accessibility) => (
                <input
                  {...accessibility}
                  id={id}
                  className={controlClass}
                  type="text"
                  inputMode={numericRegistration ? "numeric" : "text"}
                  maxLength={60}
                  autoComplete="off"
                  spellCheck={false}
                  value={value}
                  disabled={disabled || pendingSave || Boolean(busy)}
                  onChange={event => onRegistrationChange(row.line, event.target.value)}
                />
              )}
            </Field>
          );
        })}
      </div>
    </section>
  );
}

export function renderPendingEmployeeDetails({
  detailsRef,
  detailRows,
  details,
  canConfirm,
  preview,
  disabled,
  pendingSave,
  busy,
  updateDetails,
}: {
  detailsRef: RefObject<HTMLElement | null>;
  detailRows: EmployeeDetailRows;
  details: ReplacementFields["details"];
  canConfirm: boolean;
  preview: ImportSyncPreview | null;
  disabled: boolean;
  pendingSave: boolean;
  busy: string;
  updateDetails: (registration: string, update: DetailFields) => void;
}) {
  return (
    <section ref={detailsRef} aria-label="Dados cadastrais pendentes" className={local.registrations}>
      <h3>{canConfirm ? "Dados cadastrais conferidos" : "Dados cadastrais pendentes"}</h3>
      <p>Preencha só os campos solicitados para os novos colaboradores. Depois confira novamente antes de confirmar.</p>
      {detailRows.map(row => {
        const values = details[row.registration];
        const fieldDisabled = disabled || pendingSave || Boolean(busy);
        return (
          <fieldset key={row.registration} className={local.registrationFields} disabled={fieldDisabled}>
            <legend>
              {row.name} · Matrícula {row.registration}
            </legend>
            {row.needsSex && (
              <Field label="Sexo cadastral" error={preview && !values?.sex ? "Informe o sexo registrado no RH." : undefined}>
                {(id, a11y) => (
                  <select
                    {...a11y}
                    id={id}
                    className={controlClass}
                    value={values?.sex ?? ""}
                    required
                    onChange={event => {
                      const sex = event.target.value;
                      updateDetails(row.registration, { sex: sex === "M" || sex === "F" ? sex : undefined });
                    }}
                  >
                    <option value="">Selecione</option>
                    <option value="F">Feminino</option>
                    <option value="M">Masculino</option>
                  </select>
                )}
              </Field>
            )}
            {row.needsAdmission && (
              <Field label="Data de admissão" error={preview && !values?.activeFrom ? "Informe a data de admissão." : undefined}>
                {(id, a11y) => (
                  <input
                    {...a11y}
                    id={id}
                    className={controlClass}
                    type="date"
                    min="1900-01-01"
                    max="2099-12-31"
                    value={values?.activeFrom ?? ""}
                    required
                    onChange={event => updateDetails(row.registration, { activeFrom: event.target.value || undefined })}
                  />
                )}
              </Field>
            )}
          </fieldset>
        );
      })}
    </section>
  );
}
