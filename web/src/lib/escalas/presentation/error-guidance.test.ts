import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { errorArea, errorGuidance, messageWithGuidance } from "./error-guidance";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Every code thrown as an EscalaError, read from the source so a new code cannot ship without orientation. */
function thrownCodes() {
  const codes = new Set<string>();
  for (const file of [...sources(join(process.cwd(), "src/lib")), ...sources(join(process.cwd(), "src/app/api"))]) {
    for (const match of readFileSync(file, "utf8").matchAll(/new EscalaError\(\s*\d+,\s*"([A-Z][A-Z0-9_]+)"/g)) codes.add(match[1]);
  }
  return [...codes].sort();
}

describe("orientação padrão dos erros de Escalas", () => {
  it("lê os códigos lançados pelo servidor", () => {
    expect(thrownCodes().length).toBeGreaterThan(250);
  });

  it.each(thrownCodes())("%s diz onde corrigir", code => {
    expect(errorArea(code), `${code} sem área em error-guidance`).toBeDefined();
    expect(errorGuidance(code)).toContain("Onde corrigir:");
  });

  it("acrescenta a orientação uma só vez e indica o próximo passo", () => {
    const once = messageWithGuidance("ESCALA_WORKBOOK_STALE", "A planilha mudou.");
    expect(once).toBe(
      "A planilha mudou. Onde corrigir: Importar planilha (XLSX), dentro do rascunho. Recarregue o rascunho e confira os dados atuais antes de repetir; nada foi perdido.",
    );
    expect(messageWithGuidance("ESCALA_WORKBOOK_STALE", once)).toBe(once);
    expect(errorGuidance("ESCALA_ACTION_FORBIDDEN")).toContain("administrador");
  });

  it("deixa a mensagem como está quando o código é de outro módulo", () => {
    expect(messageWithGuidance("SOLVER_BUSY", "Ocupado.")).toBe("Ocupado.");
  });
});
