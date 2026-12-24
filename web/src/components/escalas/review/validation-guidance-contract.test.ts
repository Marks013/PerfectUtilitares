import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EscalaIssue } from "@/lib/escalas/types";
import { groupValidationIssues } from "./validation-guidance";

const lib = join(process.cwd(), "src/lib/escalas");
const sources = [
  ...readdirSync(join(lib, "validation"))
    .filter(file => /^validation[\w-]*\.ts$/.test(file) && !file.endsWith(".test.ts"))
    .map(file => join(lib, "validation", file)),
  join(lib, "hours/hours-reference.ts"),
  join(lib, "shift-catalog/manual-override.ts"),
];

/** Codes the validators emit with a literal, read from the source so a new rule cannot ship without orientation. */
function emittedCodes() {
  const codes = new Set<string>();
  for (const file of sources) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/\bissue\(\s*"([A-Z][A-Z0-9_]{3,})"/g)) codes.add(match[1]);
    for (const match of text.matchAll(/\bcode:\s*"([A-Z][A-Z0-9_]{3,})"\s*,\s*severity:/g)) codes.add(match[1]);
  }
  return codes;
}

// Codes that carry their own message built from the data (counts, dates) and are shown as written.
const SELF_EXPLANATORY = new Set<string>();

describe("orientação de todo código de validação", () => {
  it("lê os códigos emitidos pelos validadores", () => {
    expect(emittedCodes().size).toBeGreaterThan(30);
  });

  it.each([...emittedCodes()].sort())("%s tem orientação própria", code => {
    if (SELF_EXPLANATORY.has(code)) return;
    const message = `Mensagem técnica de ${code}`;
    const [group] = groupValidationIssues([{ code, severity: "ERROR", message } as EscalaIssue]);
    expect(group.guidance.instruction, `${code} sem orientação em validation-guidance`).not.toBe(message);
    expect(group.guidance.title.length).toBeGreaterThan(3);
  });
});
