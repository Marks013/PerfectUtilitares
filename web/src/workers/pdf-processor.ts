import { chmod, rm } from "node:fs/promises";
import {
  currentPdfCompressionProtocolRevision,
  currentPdfCompressionRevision,
} from "@/lib/pdf/compression-worker-revision";
import { createPdfProcessorServer, drainPdfProcessorServer } from "@/lib/pdf/processor-server";

const socketPath = process.env.PDF_PROCESSOR_SOCKET?.trim();
if (!socketPath) throw new Error("PDF_PROCESSOR_SOCKET ausente.");
// A credential here would defeat the isolation: refuse to start with one.
const forbidden = ["DATABASE_URL", "RESEND_API_KEY", "SMTP_PASSWORD", "PASSWORD_RECOVERY_SECRET_FILE", "AUTH_SECRET"]
  .filter((name) => process.env[name]);
if (process.env.NODE_ENV === "production" && forbidden.length) {
  throw new Error(`O processador de PDF não pode receber credenciais: ${forbidden.join(", ")}.`);
}

const server = createPdfProcessorServer({
  health: () => ({
    revision: currentPdfCompressionRevision(),
    protocolRevision: currentPdfCompressionProtocolRevision(),
  }),
  // Codes and ids only: file names and parser output may hold personal data.
  onFailure: (code, jobId) => console.error(JSON.stringify({ event: "pdf_processor_failed", code, pdfJobId: jobId })),
});

await rm(socketPath, { force: true });
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(socketPath, resolve);
});
await chmod(socketPath, 0o600);

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  // Running jobs finish inside the Compose grace period; what is left is retried by the worker.
  void drainPdfProcessorServer(server, 40_000).then(() => process.exit(0));
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
