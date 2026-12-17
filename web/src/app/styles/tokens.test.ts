import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(css|tsx?)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

describe("tokens de cor do tema", () => {
  const files = sources(join(process.cwd(), "src"));
  const text = files.map((file) => readFileSync(file, "utf8")).join("\n");

  it("todo var(--app-*) sem valor padrão tem definição", () => {
    const defined = new Set([...text.matchAll(/(--app-[\w-]+)\s*:/g)].map((match) => match[1]));
    const missing = [...new Set([...text.matchAll(/var\((--app-[\w-]+)\)/g)].map((match) => match[1]))].filter((name) => !defined.has(name));
    expect(missing).toEqual([]);
  });

  it("define os tokens nos dois temas quando a cor muda", () => {
    const foundation = readFileSync(join(process.cwd(), "src/app/styles/foundation.css"), "utf8");
    const light = foundation.slice(foundation.indexOf('html[data-theme="light"]'));
    expect(light).toContain("--app-teal-soft:");
    expect(foundation.slice(0, foundation.indexOf('html[data-theme="light"]'))).toContain("--app-teal-soft:");
  });
});
