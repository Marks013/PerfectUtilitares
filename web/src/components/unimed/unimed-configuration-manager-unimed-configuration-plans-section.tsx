"use client";

import { Plus, Trash2, UsersRound } from "lucide-react";
import type { useUnimedConfigurationManagerController } from "./unimed-configuration-manager";
import {
  type AgeBracketForm,
  ConfigSection,
  DecimalInput,
  FieldLabel,
  newAgeBracket,
  newPlanPrice,
  type PlanPriceForm,
  TextInput,
} from "./unimed-configuration-manager-model";

type Model = ReturnType<typeof useUnimedConfigurationManagerController>;

export function UnimedConfigurationPlansSection({ model }: { model: Model }) {
  const { fieldErrors, update, values: form } = model;

  // `planPrices[i]` is the price of `ageBrackets[i]`: they are loaded, added and removed together.
  // Matching by code would mix up brackets that still have no code.
  function updateAge(index: number, field: keyof Omit<AgeBracketForm, "localId">, value: string) {
    update((current) => ({
      ...current,
      ageBrackets: current.ageBrackets.map((bracket, i) => (i === index ? { ...bracket, [field]: value } : bracket)),
      planPrices:
        field === "code"
          ? current.planPrices.map((price, i) => (i === index ? { ...price, ageBracketCode: value } : price))
          : current.planPrices,
    }));
  }

  function updatePrice(index: number, field: keyof Pick<PlanPriceForm, "companyAmount" | "employeeAmount">, value: string) {
    update((current) => ({
      ...current,
      planPrices: current.planPrices.map((price, i) => (i === index ? { ...price, [field]: value } : price)),
    }));
  }

  function addBracket() {
    update((current) => {
      const next = Math.max(-1, ...current.ageBrackets.map((bracket) => Number(bracket.sortOrder) || 0)) + 1;
      const bracket = newAgeBracket(next);
      return {
        ...current,
        ageBrackets: [...current.ageBrackets, bracket],
        planPrices: [...current.planPrices, newPlanPrice(bracket.code)],
      };
    });
  }

  function removeBracket(index: number) {
    update((current) => ({
      ...current,
      ageBrackets: current.ageBrackets.filter((_, i) => i !== index),
      planPrices: current.planPrices.filter((_, i) => i !== index),
    }));
  }

  return (
<ConfigSection
          id="config-age-brackets-section"
          icon={UsersRound}
          title="Faixas etárias e valores"
          description="Uma única tabela de preço atende todos os códigos de plano."
          className={
            fieldErrors["config-age-brackets-section"]
              ? "!border-app-coral ring-2 ring-app-danger-soft"
              : ""
          }
        >
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <button
              type="button"
              onClick={addBracket}
              className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-app-border-strong bg-app-surface px-4 py-2 text-sm font-black text-app-fg"
            >
              <Plus className="size-4" aria-hidden="true" />
              Adicionar faixa
            </button>
          </div>
          {fieldErrors["config-age-brackets-section"] ? (
            <p
              className="mb-4 text-xs font-bold text-app-danger-text"
              role="alert"
            >
              {fieldErrors["config-age-brackets-section"]}
            </p>
          ) : null}
          {form.ageBrackets.length === 0 ? (
            <p className="rounded-xl border border-dashed border-app-border-strong bg-app-surface p-5 text-center text-sm text-app-muted">
              Nenhuma faixa cadastrada. Valores permanecem vazios até inclusão.
            </p>
          ) : (
            <div className="space-y-3">
              {form.ageBrackets.map((bracket, index) => (
                <div
                  key={bracket.localId}
                  className="grid gap-3 rounded-2xl border border-app-border bg-app-surface p-4 sm:grid-cols-2 xl:grid-cols-[0.7fr_1.2fr_0.55fr_0.55fr_0.55fr_0.8fr_0.8fr_auto]"
                >
                  <div>
                    <FieldLabel htmlFor={`age-code-${bracket.localId}`}>
                      Código
                    </FieldLabel>
                    <TextInput
                      id={`age-code-${bracket.localId}`}
                      value={bracket.code}
                      onChange={(value) => updateAge(index, "code", value)}
                    />
                  </div>
                  <div>
                    <FieldLabel htmlFor={`age-company-${bracket.localId}`}>
                      Valor fatura
                    </FieldLabel>
                    <DecimalInput
                      id={`age-company-${bracket.localId}`}
                      value={form.planPrices[index]?.companyAmount ?? ""}
                      onChange={(value) => updatePrice(index, "companyAmount", value)}
                    />
                  </div>
                  <div>
                    <FieldLabel htmlFor={`age-employee-${bracket.localId}`}>
                      Valor titular
                    </FieldLabel>
                    <DecimalInput
                      id={`age-employee-${bracket.localId}`}
                      value={form.planPrices[index]?.employeeAmount ?? ""}
                      onChange={(value) => updatePrice(index, "employeeAmount", value)}
                    />
                  </div>
                  <div>
                    <FieldLabel htmlFor={`age-label-${bracket.localId}`}>
                      Nome
                    </FieldLabel>
                    <TextInput
                      id={`age-label-${bracket.localId}`}
                      value={bracket.label}
                      onChange={(value) => updateAge(index, "label", value)}
                    />
                  </div>
                  <div>
                    <FieldLabel htmlFor={`age-min-${bracket.localId}`}>
                      Idade mín.
                    </FieldLabel>
                    <TextInput
                      id={`age-min-${bracket.localId}`}
                      type="number"
                      inputMode="numeric"
                      value={bracket.minAge}
                      onChange={(value) => updateAge(index, "minAge", value)}
                    />
                  </div>
                  <div>
                    <FieldLabel htmlFor={`age-max-${bracket.localId}`}>
                      Idade máx.
                    </FieldLabel>
                    <TextInput
                      id={`age-max-${bracket.localId}`}
                      type="number"
                      inputMode="numeric"
                      placeholder="Sem limite"
                      value={bracket.maxAge}
                      onChange={(value) => updateAge(index, "maxAge", value)}
                    />
                  </div>
                  <div>
                    <FieldLabel htmlFor={`age-order-${bracket.localId}`}>
                      Ordem
                    </FieldLabel>
                    <TextInput
                      id={`age-order-${bracket.localId}`}
                      type="number"
                      inputMode="numeric"
                      value={bracket.sortOrder}
                      onChange={(value) => updateAge(index, "sortOrder", value)}
                    />
                  </div>
                  <div className="flex items-end">
                    <button
                      type="button"
                      onClick={() => removeBracket(index)}
                      className="grid size-11 place-items-center rounded-xl border border-app-border text-app-danger-text hover:bg-app-danger-soft"
                      aria-label={`Remover faixa ${index + 1}`}
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </ConfigSection>
  );
}
