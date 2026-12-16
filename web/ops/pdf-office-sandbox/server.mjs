import { spawn } from "node:child_process";
import { constants, createWriteStream } from "node:fs";
import { chmod, lstat, mkdtemp, open, rm, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const MAX_INPUT_BYTES = 100 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 100 * 1024 * 1024;
const CONVERSION_TIMEOUT_MS = 180_000;
const DEFAULT_SOCKET = "/run/pdf-office/convert.sock";
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const PDF_MAGIC = Buffer.from("%PDF-", "ascii");
const formats = new Map([["/convert/docx", "docx"], ["/convert/xlsx", "xlsx"]]);

class JobFailure extends Error {
  constructor(status) {
    super(`Office job failed (${status})`);
    this.status = status;
  }
}

class SandboxFailure extends JobFailure {
  constructor() { super(503); }
}

function emptyResponse(response, status) {
  if (!response.destroyed && !response.headersSent) {
    response.writeHead(status, { "cache-control": "no-store", connection: "close" });
    response.end();
  }
}

export async function runSoffice({ input, work, signal }, launch = spawn) {
  signal.throwIfAborted();
  const grouped = process.platform !== "win32";
  const child = launch("/usr/bin/soffice", [
    "--headless", "--nologo", "--nodefault", "--nolockcheck", "--nofirststartwizard",
    `-env:UserInstallation=${pathToFileURL(join(work, "profile")).href}`,
    "--convert-to", "pdf", "--outdir", work, input,
  ], {
    cwd: work,
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: work, TMPDIR: work, XDG_CACHE_HOME: join(work, "cache") },
    detached: grouped,
    shell: false,
    stdio: "ignore",
  });
  const terminateGroup = () => {
    if (!child.pid) return;
    try {
      if (grouped) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  await new Promise((accept, reject) => {
    let terminationFailed = false;
    const stop = () => {
      try { terminateGroup(); } catch { terminationFailed = true; }
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.once("exit", stop);
    child.once("error", () => {
      signal.removeEventListener("abort", stop);
      reject(new JobFailure(503));
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (terminationFailed) reject(new SandboxFailure());
      else if (signal.aborted) reject(signal.reason);
      else if (code === null) reject(new JobFailure(503));
      else if (code !== 0) reject(new JobFailure(422));
      else accept();
    });
  });
}

async function receive(request, input, length, signal) {
  let size = 0;
  const counter = new Transform({ transform(chunk, _encoding, done) {
    size += chunk.length;
    if (size > length) done(new JobFailure(400));
    else done(null, chunk);
  } });
  await pipeline(request, counter, createWriteStream(input, { flags: "wx", mode: 0o600 }), { signal });
  if (size !== length) throw new JobFailure(400);
  const file = await open(input, "r");
  try {
    const prefix = Buffer.alloc(ZIP_MAGIC.length);
    await file.read(prefix, 0, prefix.length, 0);
    if (!prefix.equals(ZIP_MAGIC)) throw new JobFailure(422);
  } finally {
    await file.close();
  }
}

async function streamPdf(response, output, signal) {
  // User-controlled content is parsed in a child. Do not follow a link it created.
  const entry = await lstat(output).catch((error) => {
    if (error.code === "ENOENT") throw new JobFailure(422);
    throw error;
  });
  if (!entry.isFile()) throw new JobFailure(422);
  const file = await open(output, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    const { size } = stat;
    const prefix = Buffer.alloc(PDF_MAGIC.length);
    if (!stat.isFile() || size <= prefix.length || size > MAX_OUTPUT_BYTES) throw new JobFailure(422);
    await file.read(prefix, 0, prefix.length, 0);
    if (!prefix.equals(PDF_MAGIC)) throw new JobFailure(422);
    // Withhold the final byte so a complete response means scratch is gone
    // and the next job can start, without keeping the full PDF in memory.
    const lastByte = Buffer.alloc(1);
    const { bytesRead } = await file.read(lastByte, 0, 1, size - 1);
    if (bytesRead !== 1) throw new JobFailure(422);
    signal.throwIfAborted();
    response.writeHead(200, {
      "content-type": "application/pdf",
      "content-length": size,
      "cache-control": "no-store",
      connection: "close",
    });
    await pipeline(file.createReadStream({ start: 0, end: size - 2 }), response, { signal, end: false });
    return lastByte;
  } finally {
    await file.close();
  }
}

export function createOfficeServer({
  convert = runSoffice,
  temporaryRoot = tmpdir(),
  timeoutMs = CONVERSION_TIMEOUT_MS,
  clean = (work) => rm(work, { recursive: true, force: true }),
} = {}) {
  let busy = false;
  let unhealthy = false;
  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 10_000, requestTimeout: 30_000 }, async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      emptyResponse(response, unhealthy ? 503 : 204);
      return;
    }
    const extension = request.method === "POST" && formats.get(request.url);
    if (!extension || request.headers["transfer-encoding"] || request.headers["content-encoding"]) {
      emptyResponse(response, 400);
      return;
    }
    const lengthHeader = request.headers["content-length"];
    if (!lengthHeader || !/^[1-9][0-9]*$/.test(lengthHeader)) {
      emptyResponse(response, 400);
      return;
    }
    const length = Number(lengthHeader);
    if (!Number.isSafeInteger(length) || length > MAX_INPUT_BYTES) {
      emptyResponse(response, 413);
      return;
    }
    if (unhealthy || busy) {
      emptyResponse(response, unhealthy ? 503 : 429);
      return;
    }

    // LibreOffice jobs share the sandbox UID. Never retain concurrent documents.
    busy = true;
    const controller = new AbortController();
    const { signal } = controller;
    const onClose = () => { if (!response.writableFinished) controller.abort(); };
    response.once("close", onClose);
    const timer = setTimeout(() => controller.abort(new JobFailure(504)), timeoutMs);
    timer.unref();
    let work;
    let lastByte;
    try {
      work = await mkdtemp(join(temporaryRoot, "office-job-"));
      const input = join(work, `input.${extension}`);
      await receive(request, input, length, signal);
      await convert({ input, work, signal });
      lastByte = await streamPdf(response, join(work, "input.pdf"), signal);
    } catch (error) {
      if (error instanceof SandboxFailure) unhealthy = true;
      const failure = signal.aborted ? signal.reason : error;
      if (response.headersSent) response.destroy();
      else emptyResponse(response, failure instanceof JobFailure ? failure.status : 503);
    } finally {
      clearTimeout(timer);
      response.removeListener("close", onClose);
      if (work) {
        try { await clean(work); } catch { unhealthy = true; }
      }
      busy = false;
    }
    if (lastByte && !response.destroyed) {
      if (unhealthy) response.destroy();
      else response.end(lastByte);
    }
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.on("checkContinue", (_request, response) => emptyResponse(response, 400));
  return server;
}

function socketIsStale(socketPath) {
  return new Promise((accept, reject) => {
    const socket = createConnection({ path: socketPath });
    socket.setTimeout(1000);
    socket.once("connect", () => { socket.destroy(); accept(false); });
    socket.once("timeout", () => { socket.destroy(); reject(new Error("Office socket probe timed out")); });
    socket.once("error", (error) => {
      if (error.code === "ECONNREFUSED") accept(true);
      else reject(error);
    });
  });
}

export async function listenOfficeSocket(server, socketPath) {
  if (!isAbsolute(socketPath) || process.platform === "win32") throw new Error("Office socket requires an absolute Unix path");
  const previous = await lstat(socketPath).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (previous) {
    if (!previous.isSocket() || previous.uid !== process.getuid() || !(await socketIsStale(socketPath))) {
      throw new Error("Office socket already in use or invalid");
    }
    // Only this service has write access to the socket volume. Do not remove a
    // replacement socket or any non-socket entry at startup.
    const current = await lstat(socketPath);
    if (current.dev !== previous.dev || current.ino !== previous.ino) throw new Error("Office socket changed");
    await unlink(socketPath);
  }
  await new Promise((accept, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.removeListener("error", reject); accept(); });
  });
  try {
    await chmod(socketPath, 0o666);
  } catch (error) {
    server.close();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const server = createOfficeServer();
  const stop = () => { server.close(); server.closeAllConnections(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await listenOfficeSocket(server, process.env.PDF_OFFICE_SOCKET || DEFAULT_SOCKET);
  } catch {
    console.error("Office sandbox could not start");
    process.exitCode = 1;
  }
}
