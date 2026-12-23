import { afterEach, describe, expect, it, vi } from "vitest";
import { runCompressionTool } from "./compression-process";
import { toolProcessEnvironment } from "./office-process-environment";

afterEach(() => vi.unstubAllEnvs());

describe("environment of the external PDF tools", () => {
  it("keeps what qpdf, Ghostscript, Poppler and OCRmyPDF need to run", () => {
    for (const [key, value] of Object.entries({
      PATH: "/usr/bin",
      HOME: "/tmp",
      TMPDIR: "/tmp/work",
      TESSDATA_PREFIX: "/usr/share/tessdata",
      OMP_THREAD_LIMIT: "1",
    }))
      vi.stubEnv(key, value);

    expect(toolProcessEnvironment()).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/tmp",
      TMPDIR: "/tmp/work",
      TESSDATA_PREFIX: "/usr/share/tessdata",
      OMP_THREAD_LIMIT: "1",
    });
  });

  it("does not hand the database password or e-mail key to a tool that reads the PDF", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://user:secret@db/app");
    vi.stubEnv("RESEND_API_KEY", "re_secret");
    vi.stubEnv("AUTH_SECRET", "secret");
    const exitsWithOneWhenSecretsLeak = "process.exit(process.env.DATABASE_URL || process.env.RESEND_API_KEY || process.env.AUTH_SECRET ? 1 : 0)";

    await expect(runCompressionTool(process.execPath, ["-e", exitsWithOneWhenSecretsLeak])).resolves.toBeUndefined();
  });
});
