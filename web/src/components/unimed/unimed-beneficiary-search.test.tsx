import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { beneficiarySearchOptions, type UnimedBeneficiary, type UnimedPricingContext } from "./unimed-beneficiary-search";

const pricing: UnimedBeneficiary["pricing"] = {
  status: "RESOLVED",
  age: 36,
  ageBracketCode: "ADULT",
  planCode: "TEST",
  companyAmount: "100.00",
  employeeAmount: "25.00",
};
const beneficiary: UnimedBeneficiary = {
  id: "beneficiary-test-5",
  registration: "5",
  fullName: "Titular Teste",
  cpf: null,
  birthDate: "1990-01-01",
  inclusionDate: null,
  category: "HOLDER",
  relationship: null,
  planCode: "TEST",
  planName: "Plano Teste",
  accommodation: null,
  hasAddon: false,
  branch: null,
  pricing,
  dependents: [],
};
const pricingContext: UnimedPricingContext = {
  referenceDate: "2026-08-04",
  dataCompetency: { year: 2026, month: 7 },
  billingClosure: null,
  addonPrices: [],
};
const fetchMock = vi.fn<typeof fetch>();
vi.stubGlobal("fetch", fetchMock);
afterEach(() => fetchMock.mockReset());

describe("beneficiary search", () => {
  it("asks for the trimmed text on the reference date and returns holders with their pricing", async () => {
    fetchMock.mockResolvedValue(Response.json({ beneficiaries: [beneficiary], pricingContext }));
    const found = await new QueryClient().fetchQuery(beneficiarySearchOptions(" 5 ", pricingContext.referenceDate));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/unimed/beneficiaries?q=5&referenceDate=2026-08-04",
      { cache: "no-store", signal: expect.any(AbortSignal) },
    );
    expect(found).toEqual({ beneficiaries: [beneficiary], pricingContext });
  });

  it.each(["", " ", "a", " a ", "."])("does not search for %j", (query) => {
    expect(beneficiarySearchOptions(query).enabled).toBe(false);
  });

  it.each(["0", "Al", "529.982.247-25"])("searches for %j", (query) => {
    expect(beneficiarySearchOptions(query).enabled).toBe(true);
  });

  it("aborts the request of a text that was replaced", async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation((_input, init) => {
      signals.push(init?.signal as AbortSignal);
      return new Promise<Response>(() => undefined);
    });
    const observer = new QueryObserver(new QueryClient(), beneficiarySearchOptions("5"));
    const stop = observer.subscribe(() => undefined);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    observer.setOptions(beneficiarySearchOptions("a"));
    expect(signals[0].aborted).toBe(true);
    stop();
  });

  it.each([
    [new Response("falha interna", { status: 500 }), "Não foi possível pesquisar beneficiários. Tente novamente."],
    [Response.json({ error: { message: "Acesso expirado." } }, { status: 401 }), "Acesso expirado."],
    [new Response("<html>"), "Não foi possível pesquisar beneficiários. Tente novamente."],
  ])("explains a refused or unreadable answer", async (response, message) => {
    fetchMock.mockResolvedValue(response);
    await expect(new QueryClient().fetchQuery(beneficiarySearchOptions("Al"))).rejects.toThrow(message);
  });
});
