import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { degrees, PDFDict, PDFDocument, PDFName, PDFPageLeaf, PDFString } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";
import { runWithPdfAbortSignal } from "@/lib/pdf/execution-abort";
import type { PdfManifest } from "@/lib/pdf/schema";
import { buildStructuralPdf, PdfStructureError, splitStructuralPdf } from "@/lib/pdf/structural";

const originalStorageDirectory = process.env.PDF_STORAGE_DIR;
let temporaryDirectory: string | null = null;

afterEach(async () => {
  process.env.PDF_STORAGE_DIR = originalStorageDirectory;
  if (temporaryDirectory) {
    await rm(temporaryDirectory, { force: true, recursive: true });
    temporaryDirectory = null;
  }
});

async function createInput(storageKey: string, sizes: Array<[number, number]>) {
  const document = await PDFDocument.create();
  sizes.forEach(([width, height]) => {
    document.addPage([width, height]);
  });
  await writeInput(storageKey, document);
}

async function writeInput(storageKey: string, document: PDFDocument) {
  const bytes = await document.save();
  if (!temporaryDirectory) {
    throw new Error("O diretório temporário do teste não foi inicializado.");
  }

  const filePath = path.join(temporaryDirectory, storageKey);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, bytes);
}

async function createLinkedInput() {
  temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-"));
  process.env.PDF_STORAGE_DIR = temporaryDirectory;
  const storageKey = "job/input/linked.pdf";
  const document = await PDFDocument.create();
  const page = document.addPage([150, 200]);
  const target = document.addPage([250, 300]);
  target.drawText("Exemplo sintético da página 2");
  const { context } = document;
  const link = { Type: "Annot", Subtype: "Link", P: page.ref, Rect: [0, 0, 50, 50] };
  const direct = context.register(
    context.obj({
      ...link,
      Dest: [target.ref, "XYZ", 15, 20, null],
    }),
  );
  const goTo = context.register(context.obj({ S: "GoTo", D: [target.ref, "Fit"] }));
  const action = context.register(context.obj({ ...link, A: goTo }));
  const external = context.register(
    context.obj({
      ...link,
      A: { S: "URI", URI: PDFString.of("https://example.org/") },
    }),
  );
  page.node.set(PDFName.of("Annots"), context.obj([direct, action, external]));
  await writeInput(storageKey, document);
  return new Map([["source", { id: "source", originalName: "linked.pdf", storageKey }]]);
}

function linkedManifest(sourcePages: number[]): PdfManifest {
  return {
    version: 1,
    pages: sourcePages.map((sourcePage, index) => ({
      id: `page-${index}`,
      artifactId: "source",
      sourcePage,
      rotation: 0,
    })),
  };
}

function readLinks(document: PDFDocument, pageIndex: number) {
  const annotations = document.getPage(pageIndex).node.Annots();
  if (!annotations) throw new Error("Expected link annotations");
  const direct = annotations.lookup(0, PDFDict).lookup(PDFName.of("Dest"));
  const goTo = annotations.lookup(1, PDFDict).lookup(PDFName.of("A"));
  const external = annotations.lookup(2, PDFDict).lookup(PDFName.of("A"), PDFDict);
  return {
    direct: direct?.toString().trim(),
    goTo: goTo instanceof PDFDict ? goTo.lookup(PDFName.of("D"))?.toString().trim() : undefined,
    external: external.lookup(PDFName.of("URI"), PDFString).decodeText(),
  };
}

function numberOfPageObjects(document: PDFDocument) {
  return document.context.enumerateIndirectObjects().filter(([, object]) => object instanceof PDFPageLeaf).length;
}

describe("structural PDF processing", () => {
  it("reopens reversed pages with their own dimensions, rotations, crops and link targets", async () => {
    const inputs = await createLinkedInput();
    const first = inputs.get("source");
    if (!first || !temporaryDirectory) throw new Error("Missing linked PDF");
    const extra = await PDFDocument.create();
    extra.addPage([375, 450]).setRotation(degrees(270));
    const storageKey = "job/input/extra.pdf";
    await writeInput(storageKey, extra);
    inputs.set("extra", { id: "extra", originalName: "extra.pdf", storageKey });
    const manifest = linkedManifest([1, 2]);
    manifest.pages[0].crop = { x: 12, y: 14, width: 105, height: 140 };
    manifest.pages[1].rotation = 90;
    manifest.pages.splice(1, 0, { id: "other", artifactId: "extra", sourcePage: 1, rotation: 0 });
    manifest.pages.reverse();
    const output = await PDFDocument.load(await buildStructuralPdf({ inputs, manifest }));
    expect(output.getPages().map(p => [p.getWidth(), p.getHeight(), p.getRotation().angle])).toEqual([
      [250, 300, 90],
      [375, 450, 270],
      [150, 200, 0],
    ]);
    expect(output.getPage(2).getCropBox()).toEqual(manifest.pages[2].crop);
    expect(readLinks(output, 2).goTo).toBe(`[ ${output.getPage(0).ref.toString()} /Fit ]`);
  });

  it("maps local links to the first included target and preserves external links", async () => {
    const inputs = await createLinkedInput();
    const bytes = await buildStructuralPdf({ inputs, manifest: linkedManifest([2, 1, 2, 1]) });
    const output = await PDFDocument.load(bytes);
    const target = output.getPage(0).ref.toString();
    expect(numberOfPageObjects(output)).toBe(4);
    for (const index of [1, 3]) {
      expect(readLinks(output, index)).toEqual({
        direct: `[ ${target} /XYZ 15 20 null ]`,
        goTo: `[ ${target} /Fit ]`,
        external: "https://example.org/",
      });
    }
  });

  it("omits pages removed from a selection even when an included page links to them", async () => {
    const inputs = await createLinkedInput();
    const bytes = await buildStructuralPdf({ inputs, manifest: linkedManifest([1]) });
    const output = await PDFDocument.load(bytes);
    expect(output.getPageCount()).toBe(1);
    expect(numberOfPageObjects(output)).toBe(1);
    expect(readLinks(output, 0)).toEqual({ direct: undefined, goTo: undefined, external: "https://example.org/" });
  });

  it("does not copy pages referenced by links into the separate split output", async () => {
    const inputs = await createLinkedInput();
    const outputs: PDFDocument[] = [];
    await splitStructuralPdf({
      inputs,
      manifest: linkedManifest([1, 2]),
      async onOutput(_instruction, bytes, index) {
        outputs[index] = await PDFDocument.load(bytes);
      },
    });
    expect(outputs.map(numberOfPageObjects)).toEqual([1, 1]);
    expect(readLinks(outputs[0], 0)).toEqual({ direct: undefined, goTo: undefined, external: "https://example.org/" });
  });

  it("stops splitting after cancellation between outputs", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    const storageKey = "job/input/a.pdf";
    await createInput(storageKey, [
      [100, 200],
      [200, 300],
    ]);
    const controller = new AbortController();
    const reason = new Error("test cancellation");
    const outputs: number[] = [];
    await expect(
      runWithPdfAbortSignal(controller.signal, () =>
        splitStructuralPdf({
          inputs: new Map([["source", { id: "source", originalName: "a.pdf", storageKey }]]),
          manifest: {
            version: 1,
            pages: [1, 2].map(sourcePage => ({
              id: String(sourcePage),
              artifactId: "source",
              sourcePage,
              rotation: 0,
            })),
          },
          onOutput(_page, _bytes, index) {
            outputs.push(index);
            controller.abort(reason);
          },
        }),
      ),
    ).rejects.toBe(reason);
    expect(outputs).toEqual([0]);
  });

  it("merges, reorders, duplicates and rotates pages", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    await createInput("job/input/a.pdf", [
      [100, 200],
      [200, 300],
    ]);
    await createInput("job/input/b.pdf", [[400, 500]]);

    const manifest: PdfManifest = {
      version: 1,
      pages: [
        {
          id: "page-b",
          artifactId: "artifact-b",
          sourcePage: 1,
          rotation: 90,
        },
        {
          id: "page-a-2",
          artifactId: "artifact-a",
          sourcePage: 2,
          rotation: 180,
        },
        {
          id: "page-a-copy",
          artifactId: "artifact-a",
          sourcePage: 2,
          rotation: 0,
        },
      ],
    };
    const progress: number[] = [];

    const result = await buildStructuralPdf({
      inputs: new Map([
        [
          "artifact-a",
          {
            id: "artifact-a",
            originalName: "a.pdf",
            storageKey: "job/input/a.pdf",
          },
        ],
        [
          "artifact-b",
          {
            id: "artifact-b",
            originalName: "b.pdf",
            storageKey: "job/input/b.pdf",
          },
        ],
      ]),
      manifest,
      onProgress(value) {
        progress.push(value);
      },
    });

    const output = await PDFDocument.load(result);
    expect(output.getPageCount()).toBe(3);
    expect(output.getPage(0).getSize()).toEqual({ width: 400, height: 500 });
    expect(output.getPage(0).getRotation().angle).toBe(90);
    expect(output.getPage(1).getSize()).toEqual({ width: 200, height: 300 });
    expect(output.getPage(1).getRotation().angle).toBe(180);
    expect(output.getPage(2).getRotation().angle).toBe(0);
    expect(progress.at(-1)).toBe(88);
  });

  it("rejects a page outside the source document", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    await createInput("job/input/a.pdf", [[100, 200]]);

    await expect(
      buildStructuralPdf({
        inputs: new Map([
          [
            "artifact-a",
            {
              id: "artifact-a",
              originalName: "a.pdf",
              storageKey: "job/input/a.pdf",
            },
          ],
        ]),
        manifest: {
          version: 1,
          pages: [
            {
              id: "missing-page",
              artifactId: "artifact-a",
              sourcePage: 2,
              rotation: 0,
            },
          ],
        },
      }),
    ).rejects.toBeInstanceOf(PdfStructureError);
  });

  it("splits pages into ordered one-page outputs", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    await createInput("job/input/a.pdf", [
      [100, 200],
      [300, 400],
    ]);
    const outputs: Array<{ index: number; size: { width: number; height: number } }> = [];

    await splitStructuralPdf({
      inputs: new Map([
        [
          "artifact-a",
          {
            id: "artifact-a",
            originalName: "a.pdf",
            storageKey: "job/input/a.pdf",
          },
        ],
      ]),
      manifest: {
        version: 1,
        pages: [
          {
            id: "second",
            artifactId: "artifact-a",
            sourcePage: 2,
            rotation: 0,
          },
          {
            id: "first",
            artifactId: "artifact-a",
            sourcePage: 1,
            rotation: 90,
          },
        ],
      },
      async onOutput(_instruction, bytes, index) {
        const output = await PDFDocument.load(bytes);
        expect(output.getPageCount()).toBe(1);
        outputs.push({ index, size: output.getPage(0).getSize() });
      },
    });

    expect(outputs.sort((a, b) => a.index - b.index)).toEqual([
      { index: 0, size: { width: 300, height: 400 } },
      { index: 1, size: { width: 100, height: 200 } },
    ]);
  });

  it("applies a crop box to the output page", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    await createInput("job/input/a.pdf", [[200, 300]]);

    const bytes = await buildStructuralPdf({
      inputs: new Map([
        [
          "artifact-a",
          {
            id: "artifact-a",
            originalName: "a.pdf",
            storageKey: "job/input/a.pdf",
          },
        ],
      ]),
      manifest: {
        version: 1,
        pages: [
          {
            id: "cropped",
            artifactId: "artifact-a",
            sourcePage: 1,
            rotation: 0,
            crop: { x: 20, y: 30, width: 160, height: 240 },
          },
        ],
      },
    });
    const document = await PDFDocument.load(bytes);

    expect(document.getPage(0).getCropBox()).toEqual({
      height: 240,
      width: 160,
      x: 20,
      y: 30,
    });
  });

  it("applies a crop relative to an existing CropBox origin", async () => {
    temporaryDirectory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-"));
    process.env.PDF_STORAGE_DIR = temporaryDirectory;
    const source = await PDFDocument.create();
    const page = source.addPage([300, 400]);
    page.setCropBox(20, 30, 240, 320);
    const storageKey = "job/input/pre-cropped.pdf";
    const filePath = path.join(temporaryDirectory, storageKey);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, await source.save());

    const bytes = await buildStructuralPdf({
      inputs: new Map([
        [
          "artifact-a",
          {
            id: "artifact-a",
            originalName: "pre-cropped.pdf",
            storageKey,
          },
        ],
      ]),
      manifest: {
        version: 1,
        pages: [
          {
            id: "cropped-again",
            artifactId: "artifact-a",
            sourcePage: 1,
            rotation: 90,
            crop: { x: 10, y: 15, width: 200, height: 280 },
          },
        ],
      },
    });
    const result = await PDFDocument.load(bytes);

    expect(result.getPage(0).getRotation().angle).toBe(90);
    expect(result.getPage(0).getCropBox()).toEqual({
      height: 280,
      width: 200,
      x: 30,
      y: 45,
    });
  });
});
