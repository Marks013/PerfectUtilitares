import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PayrollReferencePanel } from "./payroll-reference-panel";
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
