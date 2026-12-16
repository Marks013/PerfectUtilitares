import {
  type UnimedBeneficiary,
  UnimedBeneficiarySearch,
  type UnimedPricingContext,
} from "./unimed-beneficiary-search";
import {
  FieldError,
  FieldLabel,
} from "./unimed-calculation-fields";
import type {
  FieldErrors,
  FormValues,
} from "./unimed-calculation-types";
import { formatCpf } from "./unimed-calculation-utils";
import styles from "./unimed.module.css";

type IdentificationSectionProps = {
  form: FormValues;
  errors: FieldErrors;
  selectedBeneficiary: UnimedBeneficiary | null;
  selectBeneficiary: (
    beneficiary: UnimedBeneficiary,
    pricingContext: UnimedPricingContext,
  ) => void;
  clearSelectedBeneficiary: () => void;
  updateForm: <K extends keyof FormValues>(
    field: K,
    value: FormValues[K],
  ) => void;
};

export function UnimedCalculationIdentificationSection({
  form,
  errors,
  selectedBeneficiary,
  selectBeneficiary,
  clearSelectedBeneficiary,
  updateForm,
}: IdentificationSectionProps) {
  return (
    <section className={styles.section}>
      <h2 className={styles.panelTitle}>Beneficiário</h2>

      <UnimedBeneficiarySearch
        selected={selectedBeneficiary}
        referenceDate={form.exclusionDate || undefined}
        onSelect={selectBeneficiary}
        onClear={clearSelectedBeneficiary}
      />

      <div className="mt-4 grid gap-3 lg:grid-cols-2">
        <div>
          <FieldLabel htmlFor="unimed-name" required>
            Nome do colaborador
          </FieldLabel>
          <input
            id="unimed-name"
            type="text"
            autoComplete="name"
            placeholder="Digite o nome completo"
            value={form.employeeName}
            onChange={(event) =>
              updateForm("employeeName", event.target.value)
            }
            aria-invalid={Boolean(errors.employeeName)}
            aria-describedby={
              errors.employeeName ? "unimed-name-error" : undefined
            }
            className="min-h-11 w-full rounded-xl border border-[color:var(--app-border)] bg-[color:var(--app-input)] px-3 py-2.5 text-sm font-semibold text-[color:var(--app-fg)] transition focus:border-[color:var(--app-teal)]"
          />
          <FieldError
            id="unimed-name-error"
            message={errors.employeeName}
          />
        </div>
        <div>
          <FieldLabel htmlFor="unimed-cpf" required>
            CPF do Titular
          </FieldLabel>
          <input
            id="unimed-cpf"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            placeholder="000.000.000-00"
            maxLength={14}
            value={form.cpf}
            onChange={(event) =>
              updateForm("cpf", formatCpf(event.target.value))
            }
            aria-invalid={Boolean(errors.cpf)}
            aria-describedby={errors.cpf ? "unimed-cpf-error" : undefined}
            className="min-h-11 w-full rounded-xl border border-[color:var(--app-border)] bg-[color:var(--app-input)] px-3 py-2.5 text-sm font-semibold text-[color:var(--app-fg)] transition focus:border-[color:var(--app-teal)]"
          />
          <FieldError id="unimed-cpf-error" message={errors.cpf} />
        </div>
      </div>
    </section>
  );
}
