import { describe, expect, it } from "vitest";
import {
  createAttachmentHeader,
  uniqueDownloadName,
} from "@/lib/pdf/downloads";

describe("pdf downloads", () => {
  it("keeps accents and detects Windows or Unicode-equivalent ZIP collisions", () => {
    const names = new Set<string>();
    expect(uniqueDownloadName("Relatório.PDF", names)).toBe("Relatório.PDF");
    expect(uniqueDownloadName("relatório-2.pdf", names)).toBe("relatório-2.pdf");
    expect(uniqueDownloadName("RELATO\u0301RIO.pdf", names)).toBe("RELATÓRIO-3.pdf");
    expect(uniqueDownloadName("pasta\\relatório.pdf", names)).toBe("relatório-4.pdf");
  });

  it("creates an ASCII fallback and UTF-8 file name", () => {
    const header = createAttachmentHeader("Relatório final.pdf");

    expect(header).toContain('filename="Relat_rio final.pdf"');
    expect(header).toContain("filename*=UTF-8''Relat%C3%B3rio%20final.pdf");
  });

  it("keeps names unique inside a ZIP", () => {
    const names = new Set<string>();

    expect(uniqueDownloadName("resultado.pdf", names)).toBe("resultado.pdf");
    expect(uniqueDownloadName("resultado.pdf", names)).toBe("resultado-2.pdf");
    expect(uniqueDownloadName("../resultado.pdf", names)).toBe(
      "resultado-3.pdf",
    );
  });
});
