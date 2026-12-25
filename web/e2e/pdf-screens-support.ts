import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { expect, type Page } from "./fixtures";
import { waitForHydration } from "./hydration";

export type PdfCall = { method: string; path: string; body: unknown; headers: Record<string, string> };
export type PdfAnswer = { status?: number; json?: unknown; body?: Buffer; contentType?: string } | "offline";

/** A promise the test resolves when the held answer may leave the mock. */
export function gate() {
  let open!: () => void;
  const closed = new Promise<void>(resolve => {
    open = resolve;
  });
  return { closed, open };
}

/**
 * Mocks every PDF job call. `answer` receives the path after /api/pdf/jobs
 * ("" creates a job) and the list of calls records what the screen sent.
 */
export async function mockPdfApi(page: Page, answer: (call: PdfCall) => PdfAnswer | Promise<PdfAnswer>) {
  const calls: PdfCall[] = [];
  await page.route(/\/api\/pdf\/jobs(\/.*)?$/, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/pdf/jobs", "");
    const json = request.headers()["content-type"] === "application/json";
    const call = { method: request.method(), path, body: json ? request.postDataJSON() : undefined, headers: request.headers() };
    calls.push(call);
    const next = await answer(call);
    if (next === "offline") return route.abort("connectionrefused").catch(() => {});
    await route.fulfill(next).catch(() => {});
  });
  const sent = (method: string, path: string | RegExp) =>
    calls.filter(call => call.method === method && (typeof path === "string" ? call.path === path : path.test(call.path)));
  return { calls, sent };
}

export function jobBody(id: string, status: string, extra: Record<string, unknown> = {}) {
  return { job: { id, status, progress: 0, errorCode: null, errorMessage: null, artifacts: [], ...extra } };
}

export const outputArtifact = (id: string, originalName: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: "OUTPUT",
  originalName,
  sizeBytes: "2048",
  mimeType: "application/pdf",
  ...extra,
});

export const download = { contentType: "application/octet-stream", body: Buffer.from("resultado") };

export async function pdfUpload(name: string, pages = 1) {
  const pdf = await PDFDocument.create();
  for (let index = 0; index < pages; index++) pdf.addPage([400, 500]).drawText(`${name} ${index + 1}`);
  return { name, mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()) };
}

export async function imageUpload(name: string) {
  const buffer = await sharp({ create: { width: 20, height: 20, channels: 3, background: "white" } })
    .png()
    .toBuffer();
  return { name, mimeType: "image/png", buffer };
}

export const textUpload = (name: string) => ({ name, mimeType: "text/plain", buffer: Buffer.from("texto") });

/** Opens the screen and waits for React to own the file field. */
export async function openPdfScreen(page: Page, path: string) {
  await page.goto(path);
  await waitForHydration(page.locator('input[type="file"]'));
}

/** Upload progress halfway, as a slow connection would report it. */
export async function reportHalfUpload(page: Page) {
  await page.addInitScript(() => {
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      send.call(this, body);
      setTimeout(() => {
        this.upload.dispatchEvent(new ProgressEvent("progress", { lengthComputable: true, loaded: 1, total: 2 }));
      }, 100);
    };
  });
}

export async function clearPdfWork(page: Page) {
  await page.getByRole("button", { name: "Limpar trabalho", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: "Limpar trabalho", exact: true }).click();
  await expect(dialog).toBeHidden();
}

export function recordDownloads(page: Page) {
  const urls: string[] = [];
  page.on("download", item => urls.push(new URL(item.url()).pathname));
  return urls;
}
