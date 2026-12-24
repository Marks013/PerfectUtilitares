// Messages between the pdf-worker (database, queue) and the pdf-processor
// (files only). The processor handles hostile input, so everything it sends
// back is validated here as untrusted data.
import { z } from "zod";
import { PDF_PROCESSOR_OPERATIONS } from "./processor-support";

export const PDF_PROCESSOR_PATH = "/process";
export const PDF_PROCESSOR_HEALTH_PATH = "/health";
export const PDF_PROCESSOR_MAX_REQUEST_BYTES = 32 * 1024 * 1024;
export const PDF_PROCESSOR_MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;

const bytes = z.string().regex(/^[1-9]\d{0,14}$|^0$/);
const identifier = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export const processorRequestSchema = z.object({
  jobId: identifier,
  operation: z.enum(PDF_PROCESSOR_OPERATIONS),
  options: z.unknown(),
  inputs: z
    .array(
      z.object({
        id: identifier,
        originalName: z.string().max(1_024),
        storageKey: z.string().min(1).max(512),
        sizeBytes: bytes,
      }),
    )
    .min(1)
    .max(500),
});

const outputSchema = z.object({
  artifactId: z.uuid(),
  mimeType: z.string().max(128),
  // Stored as the download name: no control characters or path separators.
  originalName: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\p{Cc}/\\]+$/u),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sizeBytes: bytes,
  storageKey: z.string().min(1).max(512),
  pageCount: z.int().min(1).max(100_000).optional(),
  metadata: z
    .record(z.string(), z.unknown())
    .refine(value => JSON.stringify(value).length <= MAX_METADATA_BYTES)
    .optional(),
});

export const processorEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("progress"), value: z.number().min(0).max(100) }),
  z.object({
    type: z.literal("done"),
    result: z.object({
      outputs: z.array(outputSchema).min(1).max(5_000),
      failedInputs: z.int().min(0).max(500),
    }),
  }),
  z.object({
    type: z.literal("failed"),
    error: z.object({
      name: z.string().max(128),
      code: z
        .string()
        .max(64)
        .regex(/^[A-Z0-9_]+$/)
        .optional(),
      message: z.string().max(2_000),
    }),
  }),
]);

export type PdfProcessorRequest = z.infer<typeof processorRequestSchema>;
export type PdfProcessorEvent = z.infer<typeof processorEventSchema>;
