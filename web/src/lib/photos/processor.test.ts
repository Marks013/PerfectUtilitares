import { strFromU8, unzipSync } from "fflate";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  buildPhotoZip,
  PhotoProcessingError,
  processPhoto,
} from "@/lib/photos/processor";
import type { PhotoSettings } from "@/lib/photos/schema";

const settings: PhotoSettings = {
  width: 354,
  height: 472,
  quality: 90,
  format: "original",
  contrast: 1,
  brightness: 1,
  addBorder: false,
  borderWidth: 5,
  borderColor: "black",
  replaceOriginal: false,
  convertToJpg: false,
};

async function makeImageBuffer(format: "jpeg" | "png" | "webp" = "jpeg") {
  return sharp({
    create: {
      width: 800,
      height: 600,
      channels: 3,
      background: "#80a8d8",
    },
  })
    .toFormat(format)
    .toBuffer();
}

describe("photo processor", () => {
  it("crops and resizes an individual photo to 3x4 output", async () => {
    const photo = await processPhoto(
      {
        name: "José teste.png",
        type: "image/png",
        buffer: await makeImageBuffer("png"),
      },
      settings,
      { x: 120, y: 40, width: 360, height: 480 },
    );

    const metadata = await sharp(photo.buffer).metadata();

    expect(photo.fileName).toBe("Jose teste_editado.png");
    expect(photo.contentType).toBe("image/png");
    expect(metadata.width).toBe(354);
    expect(metadata.height).toBe(472);
  });

  it("rejects unsupported image content types before decoding", async () => {
    await expect(
      processPhoto(
        {
          name: "foto.svg",
          type: "image/svg+xml",
          buffer: Buffer.from("<svg />"),
        },
        settings,
      ),
    ).rejects.toBeInstanceOf(PhotoProcessingError);
  });

  it.each(["jpeg", "png", "webp"] as const)(
    "processes a real %s image with a matching MIME type",
    async (format) => {
      const photo = await processPhoto(
        {
          name: `foto.${format}`,
          type: `image/${format}`,
          buffer: await makeImageBuffer(format),
        },
        settings,
      );

      expect(photo.contentType).toBe(`image/${format}`);
      await expect(sharp(photo.buffer).metadata()).resolves.toMatchObject({
        format,
        width: settings.width,
        height: settings.height,
      });
    },
  );

  it.each([
    { orientation: 2, cornerColors: ["green", "red", "yellow", "blue"] },
    { orientation: 6, cornerColors: ["blue", "red", "yellow", "green"] },
  ])("applies EXIF orientation $orientation to the pixels", async ({ orientation, cornerColors }) => {
    const colors: Record<string, [number, number, number]> = {
      red: [255, 0, 0],
      green: [0, 255, 0],
      blue: [0, 0, 255],
      yellow: [255, 255, 0],
    };
    const width = orientation === 6 ? 160 : 120;
    const height = orientation === 6 ? 120 : 160;
    const source = Buffer.alloc(width * height * 3);
    const top = [colors.red, colors.green];
    const bottom = [colors.blue, colors.yellow];
    for (let y = 0; y < height; y += 1) {
      const row = y < height / 2 ? top : bottom;
      for (let x = 0; x < width; x += 1) {
        const color = x < width / 2 ? row[0] : row[1];
        source.set(color, (y * width + x) * 3);
      }
    }
    const input = await sharp(source, { raw: { width, height, channels: 3 } })
      .withMetadata({ orientation })
      .jpeg({ quality: 95 })
      .toBuffer();
    const photo = await processPhoto(
      { name: "foto.jpg", type: "image/jpeg", buffer: input },
      { ...settings, width: 60, height: 80, format: "png" },
    );

    const decoded = sharp(photo.buffer);
    expect((await decoded.metadata()).orientation).toBeUndefined();
    const { data, info } = await decoded.raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 60, height: 80, channels: 3 });
    const corners = [[8, 8], [51, 8], [8, 71], [51, 71]];
    corners.forEach(([x, y], index) => {
      const start = (y * info.width + x) * info.channels;
      const expected = colors[cornerColors[index]];
      expected.forEach((channel, position) => {
        expect(Math.abs(data[start + position] - channel)).toBeLessThan(8);
      });
    });
  });

  it.each(["jpeg", "webp"] as const)(
    "does not recompress a %s input before applying the manual crop",
    async (format) => {
      const noise = Buffer.alloc(120 * 160 * 3);
      for (let index = 0; index < noise.length; index += 1) noise[index] = (index * 7919 + (index >> 3) * 104729) % 256;
      const input = await sharp(noise, { raw: { width: 120, height: 160, channels: 3 } })
        .toFormat(format, { quality: 100 })
        .toBuffer();

      const photo = await processPhoto(
        { name: `foto.${format}`, type: `image/${format}`, buffer: input },
        { ...settings, width: 120, height: 160, format: "png" },
        { x: 0, y: 0, width: 120, height: 160 },
      );

      const pixels = (buffer: Buffer) => sharp(buffer).removeAlpha().raw().toBuffer();
      expect((await pixels(photo.buffer)).equals(await pixels(input))).toBe(true);
    },
  );

  it("reads the manual crop in the coordinates of the EXIF-oriented image", async () => {
    const source = Buffer.alloc(160 * 120 * 3);
    for (let y = 0; y < 60; y += 1) {
      for (let x = 0; x < 80; x += 1) source.set([255, 0, 0], (y * 160 + x) * 3);
    }
    const input = await sharp(source, { raw: { width: 160, height: 120, channels: 3 } })
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 95 })
      .toBuffer();

    // Rotated 90 degrees, the red top-left quadrant of the file is the top-right one.
    const photo = await processPhoto(
      { name: "foto.jpg", type: "image/jpeg", buffer: input },
      { ...settings, width: 60, height: 80, format: "png" },
      { x: 60, y: 0, width: 60, height: 80 },
    );

    const data = await sharp(photo.buffer).removeAlpha().raw().toBuffer();
    for (const [x, y] of [[4, 4], [55, 75]]) {
      const start = (y * 60 + x) * 3;
      expect(data[start]).toBeGreaterThan(247);
      expect(data[start + 1] + data[start + 2]).toBeLessThan(16);
    }
  });

  it("reports a truncated image as unreadable also with a manual crop", async () => {
    const input = await makeImageBuffer("jpeg");

    await expect(
      processPhoto(
        { name: "foto.jpg", type: "image/jpeg", buffer: input.subarray(0, Math.floor(input.length / 2)) },
        settings,
        { x: 0, y: 0, width: 300, height: 400 },
      ),
    ).rejects.toMatchObject({ code: "INVALID_IMAGE" });
  });

  it("preserves PNG transparency when resizing without a manual crop", async () => {
    const input = await sharp({
      create: {
        width: 120,
        height: 160,
        channels: 4,
        background: { r: 80, g: 160, b: 220, alpha: 0.5 },
      },
    }).png().toBuffer();
    const photo = await processPhoto(
      { name: "foto.png", type: "image/png", buffer: input },
      { ...settings, width: 60, height: 80 },
    );

    const { data, info } = await sharp(photo.buffer).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 60, height: 80, channels: 4 });
    expect(data[3]).toBe(128);
  });

  it("rejects valid JPEG bytes declared as PNG", async () => {
    await expect(
      processPhoto(
        {
          name: "foto.png",
          type: "image/png",
          buffer: await makeImageBuffer(),
        },
        settings,
      ),
    ).rejects.toMatchObject({ code: "INVALID_IMAGE_TYPE" });
  });

  it("rejects SVG bytes disguised as a JPEG", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><rect width="50" height="50" fill="blue"/></svg>';
    await expect(
      processPhoto(
        { name: "foto.jpg", type: "image/jpeg", buffer: Buffer.from(svg) },
        settings,
      ),
    ).rejects.toMatchObject({ code: "INVALID_IMAGE_TYPE" });
  });

  it("rejects a corrupt image even when the signature matches", async () => {
    await expect(
      processPhoto(
        {
          name: "foto.jpg",
          type: "image/jpeg",
          buffer: Buffer.from([0xff, 0xd8, 0xff]),
        },
        settings,
      ),
    ).rejects.toMatchObject({ code: "INVALID_IMAGE" });
  });

  it("generates a zip with processed photos", async () => {
    const photo = await processPhoto(
      {
        name: "foto.jpg",
        type: "image/jpeg",
        buffer: await makeImageBuffer(),
      },
      settings,
    );

    const zipBuffer = await buildPhotoZip([photo]);
    const zip = unzipSync(zipBuffer);

    expect(Object.keys(zip)).toEqual(["foto_editado.jpg"]);
  });

  it("can force JPG output and replace the original file name", async () => {
    const photo = await processPhoto(
      {
        name: "foto.png",
        type: "image/png",
        buffer: await makeImageBuffer("png"),
      },
      {
        ...settings,
        replaceOriginal: true,
        convertToJpg: true,
      },
    );

    expect(photo.fileName).toBe("foto.jpg");
    expect(photo.contentType).toBe("image/jpeg");
  });

  it("preserves safe spaces and hyphens while normalizing JPEG output to .jpg", async () => {
    const photo = await processPhoto(
      {
        name: "ARILIG - HIPER.jpeg",
        type: "image/jpeg",
        buffer: await makeImageBuffer(),
      },
      {
        ...settings,
        format: "jpeg",
        replaceOriginal: true,
      },
    );

    expect(photo.fileName).toBe("ARILIG - HIPER.jpg");
    expect(photo.contentType).toBe("image/jpeg");
  });

  it("keeps duplicate output names unique inside the zip", async () => {
    const photo = await processPhoto(
      {
        name: "foto.jpg",
        type: "image/jpeg",
        buffer: await makeImageBuffer(),
      },
      settings,
    );

    const zipBuffer = await buildPhotoZip([photo, photo]);
    const zip = unzipSync(zipBuffer);

    expect(Object.keys(zip)).toEqual([
      "foto_editado.jpg",
      "foto_editado-2.jpg",
    ]);
  });

  it("avoids case-insensitive collisions with both original and suffixed ZIP entries", async () => {
    const image = await makeImageBuffer();
    const originals = ["foto.jpg", "FOTO-2.jpg", "FOTO.jpg", "foto.jpg"];
    const photos = await Promise.all(originals.map((name) => processPhoto(
      { name, type: "image/jpeg", buffer: image },
      { ...settings, replaceOriginal: true },
    )));
    const failureReport = "Uma imagem não pôde ser processada.";
    const zip = unzipSync(await buildPhotoZip(photos, failureReport));

    expect(Object.keys(zip)).toEqual([
      "foto.jpg", "FOTO-2.jpg", "FOTO-3.jpg", "foto-4.jpg", "falhas.txt",
    ]);
    expect(Buffer.from(zip["FOTO-3.jpg"])).toEqual(photos[2].buffer);
    expect(strFromU8(zip["falhas.txt"])).toBe(failureReport);
  });

  it("applies legacy-style brightness, contrast and border settings", async () => {
    const photo = await processPhoto(
      {
        name: "foto.jpg",
        type: "image/jpeg",
        buffer: await makeImageBuffer(),
      },
      {
        ...settings,
        contrast: 1.2,
        brightness: 1.1,
        addBorder: true,
        borderWidth: 5,
      },
    );

    const metadata = await sharp(photo.buffer).metadata();

    expect(metadata.width).toBe(354);
    expect(metadata.height).toBe(472);
  });

  it("applies five border pixels within the same 3×4 canvas", async () => {
    const input = { name: "foto.png", type: "image/png", buffer: await makeImageBuffer("png") };
    for (const addBorder of [false, true]) {
      const photo = await processPhoto(input, { ...settings, addBorder });
      const { data, info } = await sharp(photo.buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      expect(info).toMatchObject({ width: 354, height: 472, channels: 3 });
      const pixel = (x: number, y: number) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
      expect(pixel(20, 4)).toEqual(addBorder ? [0, 0, 0] : [128, 168, 216]);
      expect(pixel(20, 5)).toEqual([128, 168, 216]);
    }
  });
});

it("preserva nomes com acentos no ZIP", async () => {
  const photo = { fileName: "João Conceição.jpg", contentType: "image/jpeg", buffer: Buffer.from("abc"), width: 1, height: 1 };

  const files = unzipSync(await buildPhotoZip([photo], "1. fotão: inválida"));

  expect(Object.keys(files)).toEqual(["João Conceição.jpg", "falhas.txt"]);
  expect(strFromU8(files["João Conceição.jpg"])).toBe("abc");
  expect(strFromU8(files["falhas.txt"])).toBe("1. fotão: inválida");
});
