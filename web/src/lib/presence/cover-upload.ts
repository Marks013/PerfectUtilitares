import sharp from "sharp";
import { z } from "zod";
import { boundedRequestBody, RequestBodyReadError } from "@/lib/api/bounded-body";
import { jsonError, requireContentType, requireMaxContentLength } from "@/lib/api/security";

const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_PIXELS = 24_000_000;
const MAX_INPUT_EDGE = 12_000;
const MAX_OUTPUT_EDGE = 1920;
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const COVER_ID = z.string().cuid().max(40);

const privateHeaders = {
  "Cache-Control": "private, no-store",
  Vary: "Cookie",
};

export function readPresenceCoverId(request: Request) {
  const ids = new URL(request.url).searchParams.getAll("id");
  if (ids.length !== 1) return null;
  const parsed = COVER_ID.safeParse(ids[0]);
  return parsed.success ? parsed.data : null;
}

export function presenceCoverResponse(bytes: Uint8Array) {
  return new Response(Uint8Array.from(bytes), {
    headers: {
      ...privateHeaders,
      "Content-Type": "image/webp",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function presenceCoverNotFound() {
  const response = jsonError(404, "COVER_NOT_FOUND", "Capa não encontrada.");
  response.headers.set("Vary", "Cookie");
  return response;
}

function identifyImage(bytes: Buffer) {
  if (bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) return "jpeg";
  if (bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return "png";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return "webp";
  }
  return null;
}

function isAnimatedPng(bytes: Buffer) {
  // Sharp's metadata does not report APNG frames. Inspect complete PNG chunks.
  for (let start = PNG_SIGNATURE.length; start + 12 <= bytes.length;) {
    const type = bytes.toString("ascii", start + 4, start + 8);
    if (type === "IEND") return false;
    if (type === "acTL" || type === "fcTL" || type === "fdAT") return true;
    start += bytes.readUInt32BE(start) + 12;
  }
  return false;
}

function invalidCover() {
  return jsonError(400, "INVALID_COVER_IMAGE", "Envie uma foto válida e sem animação em JPG, PNG ou WebP.");
}

function invalidSize() {
  return jsonError(413, "PAYLOAD_TOO_LARGE", "Envie uma foto de até 6 MB.");
}

export async function readPresenceCoverUpload(request: Request): Promise<
  { bytes: Buffer; error?: never } | { bytes?: never; error: Response }
> {
  const contentTypeError = requireContentType(request, ["image/jpeg", "image/png", "image/webp"]);
  if (contentTypeError) return { error: contentTypeError };
  const lengthError = requireMaxContentLength(request, MAX_UPLOAD_BYTES);
  if (lengthError) return { error: lengthError };
  if (!request.body) return { error: invalidCover() };

  const { stream, cancel } = boundedRequestBody(request.body, MAX_UPLOAD_BYTES, 60_000);
  let bytes: Buffer;
  try {
    bytes = Buffer.from(await new Response(stream).arrayBuffer());
  } catch (error) {
    if (error instanceof RequestBodyReadError) {
      return {
        error: error.code === "PAYLOAD_TOO_LARGE"
          ? invalidSize()
          : jsonError(408, "REQUEST_TIMEOUT", "O envio demorou demais. Tente novamente."),
      };
    }
    return { error: invalidCover() };
  } finally {
    cancel();
  }

  const format = identifyImage(bytes);
  const mime = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (!format || mime !== `image/${format}`) return { error: invalidCover() };
  if (
    (format === "png" && isAnimatedPng(bytes)) ||
    (format === "webp" && bytes.toString("ascii", 12, 16) === "VP8X" && (bytes[20] & 2) !== 0)
  ) {
    return { error: invalidCover() };
  }

  try {
    const image = sharp(bytes, { failOn: "warning", limitInputPixels: MAX_INPUT_PIXELS });
    const metadata = await image.metadata();
    if (
      metadata.format !== format ||
      !metadata.width || metadata.width > MAX_INPUT_EDGE ||
      !metadata.height || metadata.height > MAX_INPUT_EDGE ||
      (metadata.pages ?? 1) !== 1
    ) {
      return { error: invalidCover() };
    }
    const output = await image.autoOrient()
      .resize(MAX_OUTPUT_EDGE, MAX_OUTPUT_EDGE, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    if (output.byteLength > MAX_OUTPUT_BYTES) {
      return { error: jsonError(413, "COVER_OUTPUT_TOO_LARGE", "A foto é muito detalhada. Reduza a resolução e tente novamente.") };
    }
    return { bytes: output };
  } catch {
    return { error: invalidCover() };
  }
}
