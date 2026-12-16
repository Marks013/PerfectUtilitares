import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { useConfirm } from "./confirm-dialog";

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

function Probe() {
  const { confirm, dialog } = useConfirm();
  return <div data-ready={typeof confirm === "function"}>{dialog}</div>;
}

describe("confirmação por diálogo", () => {
  it("começa fechada e entrega a função de confirmar", () => {
    const html = renderToStaticMarkup(<Probe />);
    expect(html).toContain('data-ready="true"');
    expect(html).not.toContain("role=\"alertdialog\"");
  });

  it("nenhuma tela usa window.confirm, que ignora tema e foco do sistema", () => {
    const offenders = sources(join(process.cwd(), "src"))
      .filter((file) => /window\.confirm\(/.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });
});
