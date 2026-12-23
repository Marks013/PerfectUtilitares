import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ABSENCE_END_LABEL, ABSENCE_OPEN_ENDED_LABEL, ABSENCE_START_LABEL, AbsenceDateFields } from "./absence-date-fields";

const noop = () => undefined;

describe("datas de afastamento", () => {
  it("usa os mesmos rótulos e limites em todos os formulários", () => {
    const html = renderToStaticMarkup(
      <AbsenceDateFields
        start="2026-12-20"
        end="2026-12-24"
        onStart={noop}
        onEnd={noop}
        startMin="2026-12-13"
        startMax="2026-12-31"
        endMin="2026-12-20"
        endMax="2026-12-31"
      />,
    );
    expect(html).toContain(ABSENCE_START_LABEL);
    expect(html).toContain(ABSENCE_END_LABEL);
    expect(html).toContain('value="2026-12-24"');
    expect(html).toContain('min="2026-12-20"');
    expect(html).toContain('max="2026-12-31"');
    expect(ABSENCE_OPEN_ENDED_LABEL).toBe("Sem data de retorno");
  });

  it("trava o último dia quando não há data de retorno e pode ocultá-lo", () => {
    const locked = renderToStaticMarkup(<AbsenceDateFields start="2026-12-20" end="2026-12-24" onStart={noop} onEnd={noop} endState="disabled" />);
    expect(locked).toContain(ABSENCE_END_LABEL);
    expect(locked).not.toContain('value="2026-12-24"');
    expect(locked).toMatch(/<input[^>]*disabled/);
    const hidden = renderToStaticMarkup(<AbsenceDateFields start="2026-12-20" end="" onStart={noop} onEnd={noop} endState="hidden" />);
    expect(hidden).not.toContain(ABSENCE_END_LABEL);
  });

  it("mostra o erro de cada data", () => {
    const html = renderToStaticMarkup(
      <AbsenceDateFields start="" end="" onStart={noop} onEnd={noop} startError="Escolha uma data." endError="Informe o fim." />,
    );
    expect(html).toContain("Escolha uma data.");
    expect(html).toContain("Informe o fim.");
  });
});
