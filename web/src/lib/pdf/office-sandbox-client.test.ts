import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runWithPdfAbortSignal } from "./execution-abort";
import { convertOfficeThroughSandbox } from "./office-sandbox-client";

describe("isolated Office converter transport", () => {
  let directory: string;
  let socket: string;
  let server: Server;
  const documentBytes = Buffer.from("synthetic Office content");

  beforeEach(async () => {
    directory = await mkdtemp(path.join(process.env.PDF_OFFICE_TEST_TMP || os.tmpdir(), "office-client-"));
    socket = process.platform === "win32" ? `\\\\.\\pipe\\office-client-${randomUUID()}` : path.join(directory, "lo.sock");
    try {
      await writeFile(path.join(directory, "sample.docx"), documentBytes);
      await writeFile(path.join(directory, "sample.xlsx"), documentBytes);
      server = createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socket, resolve);
      });
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  });

  afterEach(async () => {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it.each(["docx", "xlsx"])("streams %s and receives a PDF without sending filenames or credentials", async extension => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const expectedPdf = Buffer.from(await pdf.save());
    let observed: unknown;
    server.on("request", (incoming, response) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.once("end", () => {
        observed = { method: incoming.method, url: incoming.url, headers: incoming.headers, bytes: Buffer.concat(chunks) };
        response.setHeader("Content-Type", "application/pdf");
        response.setHeader("Content-Length", expectedPdf.length);
        response.end(expectedPdf);
      });
    });
    await expect(convertOfficeThroughSandbox(socket, path.join(directory, `sample.${extension}`))).resolves.toEqual(expectedPdf);
    expect(observed).toMatchObject({
      method: "POST",
      url: `/convert/${extension}`,
      bytes: documentBytes,
      headers: { "content-length": String(documentBytes.length), "content-type": "application/octet-stream" },
    });
    const { headers } = observed as { headers: Record<string, unknown> };
    expect(headers).not.toHaveProperty("cookie");
    expect(headers).not.toHaveProperty("authorization");
    expect(headers).not.toHaveProperty("content-disposition");
  });

  it.each([
    [422, "OFFICE_SANDBOX_DOCUMENT_REJECTED"],
    [429, "OFFICE_SANDBOX_UNAVAILABLE"],
    [503, "OFFICE_SANDBOX_UNAVAILABLE"],
    [504, "OFFICE_CONVERSION_TIMEOUT"],
  ])("maps status %s without exposing converter error details", async (status, code) => {
    server.on("request", (incoming, response) => {
      incoming.resume();
      response.writeHead(status);
      response.end("private error");
    });
    await expect(convertOfficeThroughSandbox(socket, path.join(directory, "sample.docx"))).rejects.toMatchObject({
      code,
      message: expect.not.stringContaining("private error"),
    });
  });

  it("rejects an invalid or interrupted response without returning partial bytes", async () => {
    server.once("request", (incoming, response) => {
      incoming.resume();
      response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "5" }).end("wrong");
    });
    await expect(convertOfficeThroughSandbox(socket, path.join(directory, "sample.docx"))).rejects.toMatchObject({
      code: "OFFICE_OUTPUT_INVALID",
    });
    server.once("request", (incoming, response) => {
      incoming.resume();
      response.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": "5000" });
      response.write("%PDF-1.7");
      response.end();
    });
    await expect(convertOfficeThroughSandbox(socket, path.join(directory, "sample.docx"))).rejects.toMatchObject({
      code: "OFFICE_SANDBOX_UNAVAILABLE",
    });
  });

  it("closes the socket and preserves the exact job cancellation", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled by test");
    const closed = new Promise<void>(resolve => {
      server.once("request", (incoming, response) => {
        response.once("close", resolve);
        incoming.once("end", () => controller.abort(reason));
        incoming.resume();
      });
    });
    await expect(runWithPdfAbortSignal(controller.signal, () => convertOfficeThroughSandbox(socket, path.join(directory, "sample.xlsx")))).rejects.toBe(reason);
    await closed;
  });

  it("queues Office jobs one at a time and cancels a waiter without sending it", async () => {
    const observed: string[] = [];
    let releaseFirst!: () => void;
    let notifyFirst!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    const started = new Promise<void>(resolve => {
      notifyFirst = resolve;
    });
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const bytes = await pdf.save();
    server.on("request", (incoming, response) => {
      incoming.resume();
      incoming.once("end", () => {
        observed.push(incoming.url || "");
        const send = () =>
          response
            .writeHead(200, {
              "Content-Type": "application/pdf",
              "Content-Length": bytes.length,
            })
            .end(bytes);
        if (observed.length === 1) {
          notifyFirst();
          void gate.then(send);
        } else send();
      });
    });
    const first = convertOfficeThroughSandbox(socket, path.join(directory, "sample.docx"));
    await started;
    const controller = new AbortController();
    const cancelled = runWithPdfAbortSignal(controller.signal, () => convertOfficeThroughSandbox(socket, path.join(directory, "sample.docx")));
    const reason = new Error("queued request cancelled");
    const rejected = expect(cancelled).rejects.toBe(reason);
    controller.abort(reason);
    const next = convertOfficeThroughSandbox(socket, path.join(directory, "sample.xlsx"));
    try {
      await rejected;
      expect(observed).toEqual(["/convert/docx"]);
    } finally {
      releaseFirst();
      await Promise.all([first, next]);
    }
    expect(observed).toEqual(["/convert/docx", "/convert/xlsx"]);
  });
});
