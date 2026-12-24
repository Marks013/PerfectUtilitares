import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkbookIdentityReview } from "./schedule-workbook-identity-notice";

const people = [
  { line: 5, registration: "0001", name: "Pessoa sintética", before: { sector: "Loja", role: "Operador" }, after: { sector: "Padaria", role: "Operador" } },
];

describe("cargo e setor diferentes do cadastro na prévia", () => {
  it("mostra o valor antigo e o novo e oferece a confirmação ao administrador", () => {
    const html = renderToStaticMarkup(
      <WorkbookIdentityReview identity={{ canConfirm: true, people }} confirmed={false} disabled={false} onChange={() => undefined} />,
    );
    expect(html).toContain("Cargo ou setor diferentes do cadastro (1)");
    expect(html).toContain("setor Loja → Padaria");
    expect(html).not.toContain("cargo Operador");
    expect(html).toContain("Atualizar cargo e setor no cadastro com os valores da planilha");
    expect(html).toContain("Transferência de filial não é feita por aqui");
  });

  it("explica ao operador que depende do administrador e não oferece a confirmação", () => {
    const html = renderToStaticMarkup(
      <WorkbookIdentityReview identity={{ canConfirm: false, people }} confirmed={false} disabled={false} onChange={() => undefined} />,
    );
    expect(html).toContain("Peça a um administrador");
    expect(html).not.toContain("Atualizar cargo e setor no cadastro");
  });
});
