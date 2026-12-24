import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PersonForm } from "./workforce-person-forms";

describe("cadastro de colaborador", () => {
  it("mostra um único campo de jornada, o que o formulário envia", () => {
    const html = renderToStaticMarkup(<PersonForm disabled={false} mutate={async () => true} />);

    expect(html.match(/name="journey"/g)).toHaveLength(1);
    expect(html.match(/>Jornada</g)).toHaveLength(1);
  });
});
