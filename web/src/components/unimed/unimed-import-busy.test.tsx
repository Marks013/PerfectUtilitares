import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { UnimedImportPayrollLoan, UnimedImportSourceFiles } from "./unimed-import-workspace-sections";

const file = new File(["a"], "base.csv");
const controls = (html: string) => html.match(/<(input type="file"|input[^>]*type="file"|button[^>]*aria-label="Remover)[^>]*>/g) ?? [];

describe("troca de arquivos durante o envio", () => {
  it.each([true, false])("campos e botões de remover ficam desligados só durante o envio (enviando: %s)", busy => {
    const html =
      renderToStaticMarkup(<UnimedImportSourceFiles beneficiaryFiles={[file]} invoiceFiles={[file]} addressFiles={[file]} isBusy={busy} setFiles={vi.fn()} />) +
      renderToStaticMarkup(
        <UnimedImportPayrollLoan
          files={[file]}
          isBusy={busy}
          isImporting={false}
          state={{ status: "idle", progress: 0 }}
          setFiles={vi.fn()}
          onImport={vi.fn()}
        />,
      );
    const found = controls(html);
    expect(found).toHaveLength(8);
    for (const control of found) expect(control.includes('disabled=""')).toBe(busy);
  });
});
