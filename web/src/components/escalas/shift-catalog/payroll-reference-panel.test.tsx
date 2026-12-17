import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { canRegisterPayrollReview, PayrollReferencePanel } from "./payroll-reference-panel";
import type { useCatalogTask } from "./use-catalog-task";

it("expõe a origem opcional e não apresenta confirmação antes da prévia", () => {
  const task = { busy: "", run: vi.fn() } as unknown as ReturnType<typeof useCatalogTask>;
  const html = renderToStaticMarkup(<PayrollReferencePanel disabled={false} task={task} onChanged={() => {}} />);
  expect(html).toContain("Arquivo FPRE113");
  expect(html).toContain('accept=".csv,.txt"');
  expect(html).toContain("Incluir códigos atuais do Validador");
  expect(html).toContain("Códigos oficiais adicionais");
  expect(html).toContain("Conferir códigos da folha");
  expect(html).not.toContain("códigos conferidos");
  expect(task.run).not.toHaveBeenCalled();
});

it("registra o FPRE113 com as linhas válidas mesmo quando outras foram recusadas", () => {
  const rejected = [{ code: "1600", markings: "08:00 12:00 13:00 17:00", reason: "CODE_CONFLICT" as const }];
  const fpre113 = { fpre113: "conteudo" };
  expect(canRegisterPayrollReview({ request: fpre113, result: { additions: [], rejected, confirmedEscalaCodes: [1501] } })).toBe(true);
  expect(canRegisterPayrollReview({ request: fpre113, result: { additions: [], rejected, confirmedEscalaCodes: [] } })).toBe(false);
  expect(canRegisterPayrollReview({ request: fpre113, result: { additions: [], rejected: [], confirmedEscalaCodes: [] } })).toBe(true);
  expect(canRegisterPayrollReview({ request: {}, result: { additions: [], rejected: [] } })).toBe(false);
});
