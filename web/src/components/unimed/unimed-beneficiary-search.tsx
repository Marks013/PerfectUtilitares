"use client";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { Check, Loader2, Search, UserRound, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { isValidUnimedBeneficiaryQuery } from "@/lib/unimed/beneficiary-search-query";

type UnimedResolvedPricing = {
  status:
    | "RESOLVED"
    | "MISSING_BIRTH_DATE"
    | "MISSING_PLAN_CODE"
    | "MISSING_AGE_BRACKET"
    | "MISSING_PRICE";
  age: number | null;
  ageBracketCode: string | null;
  planCode: string | null;
  companyAmount: string | null;
  employeeAmount: string | null;
};

export type UnimedPricingContext = {
  referenceDate: string;
  dataCompetency?: { year: number; month: number } | null;
  billingClosure: "OPEN" | "AUTOMATIC_DAY_25" | null;
  addonPrices: Array<{ code: string; label: string; amount: string }>;
};

export type UnimedBeneficiary = {
  id: string;
  registration: string | null;
  fullName: string;
  cpf: string | null;
  birthDate: string | null;
  inclusionDate: string | null;
  category: string | null;
  relationship: string | null;
  planCode: string | null;
  planName: string | null;
  accommodation: string | null;
  hasAddon: boolean;
  branch: { code: string; name: string } | null;
  pricing: UnimedResolvedPricing;
  dependents: Array<{
    id: string;
    fullName: string;
    birthDate: string | null;
    inclusionDate: string | null;
    category: "DEPENDENT";
    relationship: string | null;
    planCode: string | null;
    planName: string | null;
    hasAddon: boolean;
    pricing: UnimedResolvedPricing;
  }>;
};

type ApiErrorBody = {
  error?: string | { message?: string };
  details?: Array<{ message?: string }>;
};

type BeneficiarySearchMode = "NAME" | "CPF" | "REGISTRATION";

function detectedSearchMode(query: string): BeneficiarySearchMode | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const digits = trimmed.replace(/\D/g, "");
  const numericQuery = /^[\d.()\-/\s]+$/.test(trimmed);
  if (numericQuery && digits.length === 11) return "CPF";
  if (numericQuery && digits.length > 0) return "REGISTRATION";
  return "NAME";
}

function searchModeLabel(mode: BeneficiarySearchMode | null) {
  if (mode === "CPF") return "CPF exato";
  if (mode === "REGISTRATION") return "matrícula exata";
  if (mode === "NAME") return "nome";
  return null;
}

async function readSearchError(response: Response) {
  const fallback = "Não foi possível pesquisar beneficiários. Tente novamente.";
  if (response.status >= 500) return fallback;
  try {
    const body = (await response.json()) as ApiErrorBody;
    const detail = body.details?.find((item) => item.message)?.message;
    if (detail) return detail;
    if (typeof body.error === "string") return body.error;
    if (body.error?.message) return body.error.message;
  } catch {
    // Resposta sem JSON: usa mensagem segura abaixo.
  }

  return fallback;
}

const SEARCH_DEBOUNCE_MS = 350;
const SEARCH_FAILED = "Não foi possível pesquisar beneficiários. Tente novamente.";

type SearchResponse = {
  searchMode?: BeneficiarySearchMode;
  beneficiaries?: UnimedBeneficiary[];
  pricingContext?: UnimedPricingContext;
};

/** A search that no screen is waiting for any more is aborted. */
export function beneficiarySearchOptions(query: string, referenceDate?: string) {
  const term = query.trim();
  return queryOptions({
    queryKey: ["unimed-beneficiaries", term, referenceDate ?? ""] as const,
    enabled: isValidUnimedBeneficiaryQuery(term),
    queryFn: async ({ signal }) => {
      const dateQuery = referenceDate ? `&referenceDate=${encodeURIComponent(referenceDate)}` : "";
      const response = await fetch(`/api/unimed/beneficiaries?q=${encodeURIComponent(term)}${dateQuery}`, {
        cache: "no-store",
        signal,
      }).catch(() => {
        throw new Error(SEARCH_FAILED);
      });
      if (!response.ok) throw new Error(await readSearchError(response));
      const body = (await response.json().catch(() => {
        throw new Error(SEARCH_FAILED);
      })) as SearchResponse;
      return {
        beneficiaries: Array.isArray(body.beneficiaries) ? body.beneficiaries : [],
        pricingContext: body.pricingContext ?? null,
      };
    },
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

function formatCpfForDisplay(value: string | null) {
  if (!value) return "CPF não informado";
  const digits = value.replace(/\D/g, "").slice(0, 11);
  if (digits.length !== 11) return value;
  return digits.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, "$1.$2.$3-$4");
}

export function UnimedBeneficiarySearch({
  selected,
  referenceDate,
  onSelect,
  onClear,
}: {
  selected: UnimedBeneficiary | null;
  referenceDate?: string;
  onSelect: (
    beneficiary: UnimedBeneficiary,
    context: UnimedPricingContext,
  ) => void;
  onClear: () => void;
}) {
  const listId = useId();
  const statusId = useId();
  const { register, control, getValues } = useForm({ defaultValues: { query: "" } });
  const query = useWatch({ control, name: "query" });
  const [requested, setRequested] = useState("");
  const valid = isValidUnimedBeneficiaryQuery(query);
  const queryMode = detectedSearchMode(query);

  useEffect(() => {
    if (!isValidUnimedBeneficiaryQuery(query)) {
      setRequested("");
      return;
    }
    const timer = window.setTimeout(() => setRequested(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const search = useQuery(beneficiarySearchOptions(requested, referenceDate));
  const active = valid && requested !== "";
  // The last answer stays on screen while the next one loads, and is dropped by an error or a cleared box.
  const [shown, setShown] = useState<typeof search.data>(undefined);
  const answer = !active || search.isError ? undefined : (search.data ?? shown);
  if (answer !== shown) setShown(answer);
  const results = answer?.beneficiaries ?? [];
  const pricingContext = answer?.pricingContext ?? null;
  const isSearching = active && search.isFetching;
  const error = active && search.isError && !search.isFetching ? search.error.message : null;
  const hasSearched = active;

  function searchNow() {
    const term = getValues("query").trim();
    if (!isValidUnimedBeneficiaryQuery(term)) return;
    if (term === requested) void search.refetch();
    else setRequested(term);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    searchNow();
  }

  return (
    <div className="rounded-2xl border border-app-border bg-app-surface p-4 sm:p-5">
      <label
        htmlFor={`${listId}-query`}
        className="block text-sm font-black text-app-fg"
      >
        Pesquisar beneficiário
      </label>
      <p className="mt-1 text-xs leading-5 text-app-muted">
        A busca consulta primeiro a competência mais recente e, sem resultado, a
        imediatamente anterior. Use nome, CPF ou matrícula.
      </p>

      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-app-subtle"
            aria-hidden="true"
          />
          <input
            id={`${listId}-query`}
            type="search"
            {...register("query")}
            onKeyDown={handleKeyDown}
            placeholder="Nome, CPF ou matrícula"
            autoComplete="off"
            role="combobox"
            aria-autocomplete="list"
            aria-controls={results.length > 0 ? listId : undefined}
            aria-expanded={results.length > 0}
            aria-busy={isSearching}
            aria-describedby={statusId}
            className="min-h-11 w-full rounded-xl border border-app-border bg-app-input py-2.5 pr-3 pl-10 text-sm font-semibold text-app-fg transition focus:border-app-teal"
          />
        </div>
        <button
          type="button"
          onClick={searchNow}
          disabled={!valid || isSearching}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-app-action-blue px-5 py-2.5 text-sm font-black text-app-action-text transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isSearching ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <Search className="size-4" aria-hidden="true" />
          )}
          Buscar agora
        </button>
      </div>
      {queryMode ? (
        <p className="mt-2 text-xs font-bold text-app-teal">
          Pesquisa identificada: {searchModeLabel(queryMode)}.
        </p>
      ) : null}

      <div
        id={statusId}
        className="mt-3"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {isSearching ? (
          <p className="sr-only">Pesquisando beneficiários.</p>
        ) : null}
        {error ? (
          <p
            className="rounded-xl border border-app-danger-border bg-app-danger-soft p-3 text-sm font-semibold text-app-fg"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        {!error && hasSearched && !isSearching && results.length === 0 ? (
          <p className="text-sm text-app-muted">
            Nenhum beneficiário encontrado.
          </p>
        ) : null}
        {!error && hasSearched && !isSearching && results.length > 0 ? (
          <p className="sr-only">
            {results.length} resultado(s) encontrado(s). Use Tab para escolher.
          </p>
        ) : null}
      </div>

      {results.length > 0 ? (
        <ul
          id={listId}
          className="mt-3 max-h-72 space-y-2 overflow-y-auto pr-1"
          aria-label="Resultados da pesquisa"
        >
          {results.map((beneficiary) => {
            const isSelected = selected?.id === beneficiary.id;
            return (
              <li key={beneficiary.id}>
                <button
                  type="button"
                  onClick={() => {
                    if (pricingContext) onSelect(beneficiary, pricingContext);
                  }}
                  disabled={!pricingContext}
                  aria-pressed={isSelected}
                  className={`flex min-h-14 w-full items-start gap-3 rounded-xl border p-3 text-left transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-teal ${
                    isSelected
                      ? "border-app-teal bg-app-success-soft"
                      : "border-app-border bg-app-card hover:border-app-teal"
                  }`}
                >
                  <span className="grid size-9 shrink-0 place-items-center app-radius-lg bg-app-surface-strong text-app-teal">
                    {isSelected ? (
                      <Check className="size-4" aria-hidden="true" />
                    ) : (
                      <UserRound className="size-4" aria-hidden="true" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-black text-app-fg">
                      {beneficiary.fullName}
                    </span>
                    <span className="mt-1 block text-xs text-app-muted">
                      {formatCpfForDisplay(beneficiary.cpf)} · Matrícula{" "}
                      {beneficiary.registration || "não informada"}
                    </span>
                    <span className="mt-1 block text-xs text-app-fg">
                      {beneficiary.branch?.name || "Filial não informada"} ·{" "}
                      {beneficiary.planName || "Plano não informado"}
                    </span>
                    <span className="mt-1 block text-xs font-bold text-app-teal">
                      Titular
                      {beneficiary.dependents.length > 0
                        ? ` · ${beneficiary.dependents.length} dependente(s) vinculado(s)`
                        : ""}
                    </span>
                    {beneficiary.dependents.length > 0 ? (
                      <ul className="mt-2 space-y-1 text-xs text-app-muted">
                        {beneficiary.dependents.map((dependent) => (
                          <li key={dependent.id} className="break-words">
                            <span className="font-bold text-app-fg">
                              Dependente:
                            </span>{" "}
                            {dependent.fullName}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      {selected ? (
        <div className="mt-4 rounded-xl border border-app-success-border bg-app-success-soft p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-black tracking-wide text-app-teal uppercase">
                Titular selecionado
              </p>
              <p className="mt-1 text-sm font-black text-app-fg">
                {selected.fullName}
              </p>
            </div>
            <button
              type="button"
              onClick={onClear}
              className="grid size-9 shrink-0 place-items-center app-radius-lg border border-app-border text-app-muted transition hover:border-app-coral hover:text-app-danger-text"
              aria-label="Remover beneficiário selecionado"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
          {pricingContext ? (
            <p className="mt-3 text-xs text-app-muted">
              {pricingContext.dataCompetency ? (
                <>
                  Base cadastral:{" "}
                  {String(pricingContext.dataCompetency.month).padStart(2, "0")}
                  /{pricingContext.dataCompetency.year}.{" "}
                </>
              ) : null}
              Valores calculados para{" "}
              {pricingContext.referenceDate.split("-").reverse().join("/")}.
            </p>
          ) : null}
          <p className="mt-2 text-xs font-bold text-app-fg">
            Acessório Funeral: titular {selected.hasAddon ? "sim" : "não"} ·{" "}
            dependentes{" "}
            {
              selected.dependents.filter((dependent) => dependent.hasAddon)
                .length
            }
            /{selected.dependents.length}
          </p>
        </div>
      ) : null}
    </div>
  );
}
