import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  mkdir: vi.fn(),
  readFile: vi.fn(),
  readdir: vi.fn(),
  rm: vi.fn(),
  sandbox: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs/promises", () => ({
  mkdir: mocks.mkdir,
  readFile: mocks.readFile,
  readdir: mocks.readdir,
  rm: mocks.rm,
}));
vi.mock("pdf-lib", () => ({
  PDFDocument: { load: mocks.load },
}));
vi.mock("@/lib/pdf/storage", () => ({
  resolvePdfStorageKey: (key: string) => `/storage/${key}`,
}));
vi.mock("./office-sandbox-client", () => ({ convertOfficeThroughSandbox: mocks.sandbox }));

import { runWithPdfAbortSignal } from "./execution-abort";
import { convertOfficeToPdf, PdfOfficeError } from "./office";

function childProcess(event: "close" | "error", value: unknown) {
  const child = new EventEmitter() as EventEmitter & {
    kill: ReturnType<typeof vi.fn>;
    stderr: EventEmitter;
  };
  child.kill = vi.fn();
  child.stderr = new EventEmitter();
  queueMicrotask(() => child.emit(event, value));
  return child;
}

describe("office-to-PDF conversion boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.rm.mockResolvedValue(undefined);
    mocks.readFile.mockResolvedValue(Buffer.from("%PDF-test"));
    mocks.readdir.mockResolvedValue(["converted.pdf"]);
    mocks.load.mockResolvedValue({ getPageCount: () => 1 });
    mocks.spawn.mockImplementation(() => childProcess("close", 0));
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("validates the sandbox PDF in the same way as the local conversion", async () => {
    vi.stubEnv("PDF_OFFICE_SOCKET", "/pilot/convert.sock");
    mocks.sandbox.mockResolvedValueOnce(Buffer.from("%PDF-pilot"));
    const output = await convertOfficeToPdf({ jobId: "job-1", storageKey: "job-1/input/demo.xlsx" });
    expect(Buffer.from(output).toString()).toBe("%PDF-pilot");
    expect(mocks.sandbox).toHaveBeenCalledWith("/pilot/convert.sock", "/storage/job-1/input/demo.xlsx");
    expect(mocks.load).toHaveBeenCalledWith(output, { updateMetadata: false });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("does not fall back to local LibreOffice when the sandbox is configured and unavailable", async () => {
    vi.stubEnv("PDF_OFFICE_SOCKET", "/pilot/convert.sock");
    const error = new Error("sandbox unavailable");
    mocks.sandbox.mockRejectedValueOnce(error);
    await expect(convertOfficeToPdf({ jobId: "job-1", storageKey: "job-1/input/demo.docx" })).rejects.toBe(error);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("requires isolation in production even when the socket setting is missing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PDF_OFFICE_SOCKET", undefined);
    await expect(convertOfficeToPdf({ jobId: "job-1", storageKey: "job-1/input/demo.docx" }))
      .rejects.toMatchObject({ code: "OFFICE_TOOL_UNAVAILABLE" });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("runs LibreOffice with an isolated profile and validates the PDF", async () => {
    vi.stubEnv("DATABASE_URL", "synthetic-database-value");
    vi.stubEnv("RESEND_API_KEY", "synthetic-api-value");
    vi.stubEnv("LANG", "pt_BR.UTF-8");
    const onProgress = vi.fn();
    const result = await convertOfficeToPdf({
      jobId: "job-1",
      onProgress,
      storageKey: "job-1/input/document.docx",
    });

    expect(Buffer.from(result).toString()).toBe("%PDF-test");
    expect(mocks.spawn).toHaveBeenCalledWith(
      "soffice",
      expect.arrayContaining([
        "--headless",
        "--convert-to",
        "pdf",
        "/storage/job-1/input/document.docx",
      ]),
      expect.objectContaining({
        shell: false,
        stdio: ["ignore", "ignore", "pipe"],
      }),
    );
    const { env } = mocks.spawn.mock.calls[0][2];
    expect(env).toMatchObject({ LANG: "pt_BR.UTF-8", PATH: process.env.PATH, HOME: env.TMPDIR, TMP: env.TMPDIR, TEMP: env.TMPDIR });
    expect(env).not.toHaveProperty("DATABASE_URL");
    expect(env).not.toHaveProperty("RESEND_API_KEY");
    expect(mocks.rm).toHaveBeenCalledWith(
      expect.stringContaining("/storage/job-1/work/"),
      { force: true, recursive: true },
    );
    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([
      10, 20, 70, 85, 95,
    ]);
  });

  it("waits for LibreOffice to close before removing an aborted attempt's work directory", async () => {
    const controller = new AbortController();
    const reason = new Error("attempt expired");
    const child = new EventEmitter() as EventEmitter & {
      kill: ReturnType<typeof vi.fn>;
      stderr: EventEmitter;
    };
    child.kill = vi.fn();
    child.stderr = new EventEmitter();
    let notifySpawned!: () => void;
    const spawned = new Promise<void>((resolve) => { notifySpawned = resolve; });
    mocks.spawn.mockImplementationOnce(() => {
      notifySpawned();
      return child;
    });

    const result = runWithPdfAbortSignal(controller.signal, () =>
      convertOfficeToPdf({
        jobId: "job-1",
        storageKey: "job-1/input/document.docx",
      }),
    );
    const assertion = expect(result).rejects.toBe(reason);
    await spawned;
    controller.abort(reason);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    child.emit("exit", null, "SIGKILL");
    expect(mocks.rm).not.toHaveBeenCalled();
    child.emit("close", null, "SIGKILL");
    await assertion;
    expect(mocks.rm).toHaveBeenCalledOnce();
  });

  it("rejects a successful command that produced no PDF", async () => {
    mocks.readdir.mockResolvedValueOnce(["readme.txt"]);

    await expect(
      convertOfficeToPdf({
        jobId: "job-1",
        storageKey: "job-1/input/document.docx",
      }),
    ).rejects.toMatchObject({ code: "OFFICE_OUTPUT_MISSING" });
    expect(mocks.rm).toHaveBeenCalledOnce();
  });

  it("rejects an invalid or empty converted PDF", async () => {
    mocks.load.mockRejectedValueOnce(new Error("invalid PDF"));

    await expect(
      convertOfficeToPdf({
        jobId: "job-1",
        storageKey: "job-1/input/document.docx",
      }),
    ).rejects.toMatchObject({
      code: "OFFICE_OUTPUT_INVALID",
      cause: expect.any(Error),
    });
  });

  it("maps missing LibreOffice and non-zero exits to stable errors", async () => {
    mocks.spawn.mockImplementationOnce(() =>
      childProcess("error", Object.assign(new Error("missing"), { code: "ENOENT" })),
    );
    await expect(
      convertOfficeToPdf({
        jobId: "job-1",
        storageKey: "job-1/input/document.docx",
      }),
    ).rejects.toMatchObject({ code: "OFFICE_TOOL_UNAVAILABLE" });

    mocks.spawn.mockImplementationOnce(() => {
      const child = childProcess("close", 1);
      child.stderr.emit("data", Buffer.from("conversion failed"));
      return child;
    });
    await expect(
      convertOfficeToPdf({
        jobId: "job-2",
        storageKey: "job-2/input/document.docx",
      }),
    ).rejects.toBeInstanceOf(PdfOfficeError);
  });
});
