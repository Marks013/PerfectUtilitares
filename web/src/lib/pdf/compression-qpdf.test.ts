import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCompressionTool } from "./compression-process";

// CI installs qpdf and sets PERFECT_REQUIRE_QPDF, so a missing binary cannot skip these there.
const unavailable = !process.env.PERFECT_REQUIRE_QPDF && spawnSync("qpdf", ["--version"]).status !== 0;

/** A one-page PDF; `damaged` points startxref at nothing, which qpdf repairs with warnings. */
function pdf(damaged: boolean) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>"];
  let content = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = content.length;
    content += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = content.length;
  content += `xref\n0 4\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${content}trailer << /Size 4 /Root 1 0 R >>\nstartxref\n${damaged ? 7 : xref}\n%%EOF`;
}

describe.skipIf(unavailable)("qpdf exit codes with the real binary", () => {
  let directory = "";
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "perfect-qpdf-"));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function rewrite(source: string) {
    const input = path.join(directory, "input.pdf");
    const output = path.join(directory, "output.pdf");
    await writeFile(input, source, "latin1");
    await runCompressionTool("qpdf", ["--object-streams=generate", "--", input, output]);
    return { input, output };
  }

  it("keeps the output of a damaged PDF that qpdf repaired with warnings (exit code 3)", async () => {
    const { input, output } = await rewrite(pdf(true));
    // The fixture really takes the warning path, and what it wrote is a sound PDF.
    expect(spawnSync("qpdf", ["--check", input]).status).toBe(3);
    expect(spawnSync("qpdf", ["--check", output]).status).toBe(0);
    expect((await readFile(output, "latin1")).startsWith("%PDF-")).toBe(true);
  });

  it("still rejects a file that qpdf cannot read", async () => {
    await expect(rewrite("not a PDF")).rejects.toMatchObject({ code: "PDF_COMPRESSION_FAILED" });
  });
});
