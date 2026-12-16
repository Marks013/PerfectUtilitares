import { z } from "zod";
import {
  PHOTO_DEFAULTS,
  cropAreaSchema,
  photoSettingsSchema,
  type CropArea,
  type PhotoSettings,
} from "@/lib/photos/schema";
import { PhotoProcessingError, type PhotoInput } from "@/lib/photos/processor";

export function isUploadedFile(value: FormDataEntryValue | null): value is File {
  return (
    typeof value === "object" &&
    value !== null &&
    "arrayBuffer" in value &&
    "name" in value &&
    "size" in value &&
    "type" in value
  );
}

export function parsePhotoSettings(formData: FormData): PhotoSettings {
  const parsed = photoSettingsSchema.parse({
    quality: formData.get("quality") ?? undefined,
    format: formData.get("format") ?? undefined,
    contrast: formData.get("contrast") ?? undefined,
    brightness: formData.get("brightness") ?? undefined,
    addBorder: formData.get("addBorder") ?? undefined,
    borderWidth: formData.get("borderWidth") ?? undefined,
    borderColor: formData.get("borderColor") ?? undefined,
  });

  return {
    ...parsed,
    width: PHOTO_DEFAULTS.width,
    height: PHOTO_DEFAULTS.height,
    replaceOriginal: true,
    convertToJpg: false,
  };
}

export function parseCropArea(formData: FormData): CropArea | undefined {
  const rawCrop = formData.get("crop");

  if (typeof rawCrop !== "string" || rawCrop.trim().length === 0) {
    return undefined;
  }

  try {
    return cropAreaSchema.parse(JSON.parse(rawCrop));
  } catch {
    throw new PhotoProcessingError(
      "INVALID_CROP",
      "Área de corte inválida. Ajuste o recorte da foto e tente novamente.",
    );
  }
}

export function parseBatchCropAreas(formData: FormData): Record<string, CropArea> {
  const rawCrops = formData.get("crops");

  if (typeof rawCrops !== "string" || rawCrops.trim().length === 0) {
    return {};
  }

  try {
    return z.record(z.string(), cropAreaSchema).parse(JSON.parse(rawCrops));
  } catch {
    throw new PhotoProcessingError(
      "INVALID_CROP",
      "Uma ou mais áreas de corte do lote são inválidas. Ajuste o recorte das fotos e tente novamente.",
    );
  }
}

const batchEditSchema = z.strictObject({
  brightness: z.number().min(0.1).max(3),
  contrast: z.number().min(0.1).max(3),
  crop: cropAreaSchema.optional(),
});

export function parseBatchEdits(formData: FormData, fileCount: number) {
  const fields = formData.getAll("photoEdits");
  if (!fields.length) return undefined;

  try {
    const [raw] = fields;
    if (fields.length !== 1 || typeof raw !== "string" || formData.getAll("files").length !== fileCount) {
      throw new Error("Inconsistent photo edit mapping");
    }
    return z.array(batchEditSchema).length(fileCount).parse(JSON.parse(raw));
  } catch {
    throw new PhotoProcessingError(
      "INVALID_PHOTO_EDITS",
      "Os ajustes não correspondem às fotos selecionadas. Selecione o lote novamente.",
    );
  }
}

export async function readPhotoInput(file: File): Promise<PhotoInput> {
  return {
    name: file.name,
    type: file.type,
    buffer: Buffer.from(await file.arrayBuffer()),
  };
}

export function zodIssues(error: z.ZodError) {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}
