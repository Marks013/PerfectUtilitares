import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PublishResult } from "./unimed-import-workspace-model";
import { UnimedImportResult } from "./unimed-import-workspace-result";

const result: PublishResult = {
  idempotent: false,
  ready: true,
  missingSources: [],
  competencyId: "c1",
  batchId: "b1",
  summary: {
    beneficiaries: 1234,
    invoiceItems: 10,
    addresses: 5,
    branches: 2,
    skippedRows: 0,
    warnings: { unmatchedInvoiceItems: 1, unmatchedDependents: 0, ambiguousPlanCodes: 0 },
    information: { addressOnlyRows: 3 },
  },
};

describe("UnimedImportResult", () => {
  it("mostra os totais da competência completa", () => {
    const html = renderToStaticMarkup(<UnimedImportResult result={result} />);
    expect(html).toContain("Competência pronta para uso");
    expect(html).toContain("1.234");
    expect(html).toContain("Alertas de conciliação");
  });

  it("nomeia as fontes que faltam e omite os totais da competência incompleta", () => {
    const html = renderToStaticMarkup(<UnimedImportResult result={{ ...result, ready: false, missingSources: ["INVOICES", "ADDRESSES"] }} />);
    expect(html).toContain("Fontes guardadas; faltam fontes para concluir");
    expect(html).toContain("Faturas, Endereços.");
    expect(html).not.toContain("1.234");
    expect(html).not.toContain("Alertas de conciliação");
  });
});
