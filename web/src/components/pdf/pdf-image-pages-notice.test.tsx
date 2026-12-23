import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PdfImagePagesNotice } from "./pdf-image-pages-notice";

const output = (originalName: string, imagePages?: number[]) => ({
  id: originalName,
  originalName,
  metadata: imagePages ? { officeExport: { imagePages } } : null,
});

describe("warning about pages kept as pictures", () => {
  it("names each file and its pages", () => {
    const html = renderToStaticMarkup(
      <PdfImagePagesNotice outputs={[output("contrato.docx", [3]), output("recibos.docx", [1, 2, 5]), output("ok.docx")]} />,
    );

    expect(html).toContain("contrato.docx: página 3");
    expect(html).toContain("recibos.docx: páginas 1, 2 e 5");
    expect(html).not.toContain("ok.docx");
    expect(html).toContain('role="status"');
  });

  it("stays silent when every page became text", () => {
    expect(renderToStaticMarkup(<PdfImagePagesNotice outputs={[output("ok.docx")]} />)).toBe("");
  });
});
