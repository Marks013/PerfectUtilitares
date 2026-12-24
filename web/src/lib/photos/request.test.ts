import { describe, expect, it } from "vitest";
import { PHOTO_DEFAULTS, photoSettingsSchema } from "./schema";
import { parseBatchCropAreas, parsePhotoSettings } from "./request";

describe("parsePhotoSettings", () => {
  it("forces 3x4 output and preserves original file names", () => {
    const formData = new FormData();
    formData.set("width", "900");
    formData.set("height", "900");
    formData.set("format", "jpeg");
    formData.set("replaceOriginal", "false");

    const settings = parsePhotoSettings(formData);

    expect(settings.width).toBe(PHOTO_DEFAULTS.width);
    expect(settings.height).toBe(PHOTO_DEFAULTS.height);
    expect(settings.addBorder).toBe(true);
    expect(settings.replaceOriginal).toBe(true);
  });
});

describe("photo border settings", () => {
  it("keeps at least one usable pixel in both dimensions", () => {
    const settings = { width: 100, height: 190, addBorder: true };
    expect(photoSettingsSchema.safeParse({ ...settings, borderWidth: 49 }).success).toBe(true);
    const result = photoSettingsSchema.safeParse({ ...settings, borderWidth: 50 });
    expect(result.error?.issues).toMatchObject([
      {
        path: ["borderWidth"],
        message: "A borda máxima para estas dimensões é 49px.",
      },
    ]);
    expect(photoSettingsSchema.safeParse({ ...settings, addBorder: false, borderWidth: 50 }).success).toBe(true);
  });

  it("preserves the fixed 3x4 format and its existing border allowance", () => {
    const request = new FormData();
    request.set("width", "100");
    request.set("height", "100");
    request.set("borderWidth", "80");
    expect(parsePhotoSettings(request)).toMatchObject({ width: 354, height: 472, borderWidth: 80 });
  });
});

describe("parseBatchCropAreas", () => {
  it("parses crop areas by original file name for batch processing", () => {
    const formData = new FormData();
    formData.set(
      "crops",
      JSON.stringify({
        "ARILIG - HIPER.jpeg": { x: 10, y: 20, width: 300, height: 400 },
      }),
    );

    const crops = parseBatchCropAreas(formData);

    expect(crops["ARILIG - HIPER.jpeg"]).toEqual({
      x: 10,
      y: 20,
      width: 300,
      height: 400,
    });
  });
});
