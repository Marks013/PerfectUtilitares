import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createOfficeServer, listenOfficeSocket, runSoffice } from "./server.mjs";

const sample = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("synthetic archive")]);
const pdf = Buffer.from("%PDF-1.5\nsynthetic response\n%%EOF\n");

async function setup(t, options) {
  const scratch = await mkdtemp(join(process.env.PDF_OFFICE_TEST_SCRATCH || tmpdir(), "office-sandbox-test-"));
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\office-sandbox-${randomUUID()}` : join(scratch, "office.sock");
  const server = createOfficeServer({ ...options, temporaryRoot: scratch });
  t.after(async () => {
    if (server.listening) {
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    }
    await rm(scratch, { recursive: true, force: true });
  });
  if (process.platform === "win32") await once(server.listen(socketPath), "listening");
  else await listenOfficeSocket(server, socketPath);
  return { socketPath, scratch };
}

function call(socketPath, path, body, options = {}) {
  const method = body ? "POST" : "GET";
  const headers = body ? { "content-length": body.length } : {};
  let outgoing;
  const result = new Promise((resolve, reject) => {
    outgoing = request({ socketPath, path, method, headers, agent: false, ...options }, (incoming) => {
      const chunks = [];
      incoming.on("data", (chunk) => chunks.push(chunk));
      incoming.on("end", () => resolve({ status: incoming.statusCode, headers: incoming.headers, body: Buffer.concat(chunks) }));
      incoming.on("error", reject);
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
  return { outgoing, result };
}

async function waitForCleanup(scratch) {
  for (let retry = 0; retry < 100; retry++) {
    if (!(await readdir(scratch)).some((name) => name.startsWith("office-job-"))) return;
    await sleep(10);
  }
  assert.fail("Job files were not cleaned");
}

test("converts DOCX and XLSX through the local socket using a private temporary directory", async (t) => {
  const names = [];
  const { socketPath, scratch } = await setup(t, { async convert({ input, work }) {
    names.push(basename(input));
    assert.deepEqual(await readFile(input), sample);
    if (process.platform !== "win32") {
      assert.equal((await lstat(input)).mode & 0o777, 0o600);
      assert.equal((await lstat(work)).mode & 0o777, 0o700);
    }
    await writeFile(join(work, "input.pdf"), pdf);
  } });
  assert.equal((await call(socketPath, "/health").result).status, 204);
  for (const format of ["docx", "xlsx"]) {
    const result = await call(socketPath, `/convert/${format}`, sample).result;
    assert.equal(result.status, 200);
    assert.equal(result.headers["content-type"], "application/pdf");
    assert.equal(result.headers["content-length"], String(pdf.length));
    assert.deepEqual(result.body, pdf);
    await waitForCleanup(scratch);
  }
  assert.deepEqual(names, ["input.docx", "input.xlsx"]);
});

test("rejects unsupported paths, unknown length, excessive length and non-Office input without running the converter", async (t) => {
  const { socketPath, scratch } = await setup(t, { convert() { assert.fail("Converter was called"); } });
  assert.equal((await call(socketPath, "/convert/odt", sample).result).status, 400);
  assert.equal((await call(socketPath, "/convert/docx", null, { method: "POST" }).result).status, 400);
  assert.equal((await call(socketPath, "/convert/docx", null, { method: "POST", headers: { "content-length": 100 * 1024 * 1024 + 1 } }).result).status, 413);
  const result = await call(socketPath, "/convert/docx", Buffer.from("sample text")).result;
  assert.equal(result.status, 422);
  assert.equal(result.body.length, 0);
  await waitForCleanup(scratch);
});

test("keeps a single job active, reports busy without failing health and cancels disconnected work", async (t) => {
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const { socketPath, scratch } = await setup(t, { async convert({ signal }) {
    started.resolve();
    await once(signal, "abort");
    cancelled.resolve();
    signal.throwIfAborted();
  } });
  const first = call(socketPath, "/convert/docx", sample);
  const failure = assert.rejects(first.result);
  await started.promise;
  assert.equal((await call(socketPath, "/health").result).status, 204);
  assert.equal((await call(socketPath, "/convert/xlsx", sample).result).status, 429);
  first.outgoing.destroy(new Error("Synthetic disconnect"));
  await failure;
  await cancelled.promise;
  await waitForCleanup(scratch);
});

test("bounds conversion time and removes timed-out job data", async (t) => {
  const { socketPath, scratch } = await setup(t, { timeoutMs: 200, async convert({ signal }) {
    await once(signal, "abort");
    signal.throwIfAborted();
  } });
  const result = await call(socketPath, "/convert/docx", sample).result;
  assert.equal(result.status, 504);
  assert.equal(result.body.length, 0);
  await waitForCleanup(scratch);
});

test("completes the PDF only after scratch cleanup releases the slot", async (t) => {
  const cleaning = Promise.withResolvers();
  const allowCleanup = Promise.withResolvers();
  const streamedPdf = Buffer.concat([pdf, Buffer.alloc(256 * 1024, 0x20), Buffer.from("%%EOF\n")]);
  const { socketPath, scratch } = await setup(t, { async convert({ work }) {
    await writeFile(join(work, "input.pdf"), streamedPdf);
  }, async clean(work) {
    cleaning.resolve();
    await allowCleanup.promise;
    await rm(work, { recursive: true, force: true });
  } });
  let completed = false;
  const first = call(socketPath, "/convert/docx", sample).result.then((result) => {
    completed = true;
    return result;
  });
  try {
    await cleaning.promise;
    assert.equal((await call(socketPath, "/convert/xlsx", sample).result).status, 429);
    assert.equal(completed, false, "The client must not receive a complete PDF before cleanup");
  } finally {
    allowCleanup.resolve();
  }
  const result = await first;
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, streamedPdf);
  const next = await call(socketPath, "/convert/xlsx", sample).result;
  assert.equal(next.status, 200);
  assert.deepEqual(next.body, streamedPdf);
  await waitForCleanup(scratch);
});

test("does not complete a valid PDF when scratch cleanup fails", async (t) => {
  const { socketPath } = await setup(t, { async convert({ work }) {
    await writeFile(join(work, "input.pdf"), pdf);
  }, async clean() {
    throw new Error("Synthetic cleanup failure");
  } });
  await assert.rejects(call(socketPath, "/convert/docx", sample).result, { code: "ECONNRESET" });
  assert.equal((await call(socketPath, "/health").result).status, 503);
  assert.equal((await call(socketPath, "/convert/xlsx", sample).result).status, 503);
});

test("does not return a missing or invalid PDF and refuses more work after cleanup fails", async (t) => {
  const attemptedCleanup = Promise.withResolvers();
  const { socketPath } = await setup(t, { async convert({ work }) {
    await writeFile(join(work, "input.pdf"), "not a PDF");
  }, async clean() {
    attemptedCleanup.resolve();
    throw new Error("Synthetic cleanup failure");
  } });
  const result = await call(socketPath, "/convert/docx", sample).result;
  assert.equal(result.status, 422);
  assert.equal(result.body.length, 0);
  await attemptedCleanup.promise;
  assert.equal((await call(socketPath, "/health").result).status, 503);
  assert.equal((await call(socketPath, "/convert/xlsx", sample).result).status, 503);
});

test("runs LibreOffice without a shell, a home from the parent or outbound configuration", async () => {
  const child = new EventEmitter();
  const work = join(tmpdir(), "synthetic office work");
  const input = join(work, "input.docx");
  await runSoffice({ input, work, signal: new AbortController().signal }, (command, args, options) => {
    assert.equal(command, "/usr/bin/soffice");
    assert.deepEqual(args.slice(-5), ["--convert-to", "pdf", "--outdir", work, input]);
    assert.ok(args.some((arg) => arg.startsWith("-env:UserInstallation=file:") && arg.includes("synthetic%20office%20work")));
    assert.equal(options.shell, false);
    assert.equal(options.stdio, "ignore");
    assert.equal(options.env.HOME, work);
    assert.equal(options.env.TMPDIR, work);
    assert.ok(!("DATABASE_URL" in options.env));
    assert.ok(!("HTTP_PROXY" in options.env));
    queueMicrotask(() => child.emit("close", 0));
    return child;
  });
});

test("distinguishes converter termination from deterministic conversion failure", async () => {
  const work = join(tmpdir(), "synthetic office work");
  const job = { input: join(work, "input.docx"), work, signal: new AbortController().signal };
  for (const [code, status] of [[null, 503], [1, 422]]) {
    await assert.rejects(runSoffice(job, () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", code));
      return child;
    }), { status });
  }
});

test("does not replace an active socket or ordinary files; limits access to the dedicated socket path", { skip: process.platform === "win32" }, async (t) => {
  const { socketPath, scratch } = await setup(t);
  const entry = await lstat(socketPath);
  assert.ok(entry.isSocket());
  assert.equal(entry.mode & 0o777, 0o666);
  await assert.rejects(listenOfficeSocket(createOfficeServer(), socketPath), /already in use or invalid/);
  const sentinel = join(scratch, "sentinel");
  await writeFile(sentinel, "preserve");
  await assert.rejects(listenOfficeSocket(createOfficeServer(), sentinel), /already in use or invalid/);
  assert.equal(await readFile(sentinel, "utf8"), "preserve");
});
