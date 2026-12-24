import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { copyPagesWithLocalLinks } from "./structural-links";

async function sourceWithNamedDestination(format: "name tree" | "legacy") {
  const source = await PDFDocument.create();
  const from = source.addPage();
  const to = source.addPage();
  const { context } = source;
  const name = "Capítulo";
  if (format === "name tree") {
    const key = PDFHexString.fromText(name);
    const leaf = context.register(
      context.obj({
        Names: [key, { D: [to.ref, "XYZ", 18, 22, null] }],
      }),
    );
    source.catalog.set(PDFName.of("Names"), context.obj({ Dests: { Kids: [leaf] } }));
  } else {
    const table = context.obj({});
    table.set(PDFName.of(name), context.obj([to.ref, "XYZ", 18, 22, null]));
    source.catalog.set(PDFName.of("Dests"), table);
  }
  const named = format === "legacy" ? PDFName.of(name) : PDFHexString.fromText(name);
  const link = { Type: "Annot", Subtype: "Link", Rect: [0, 0, 50, 50] };
  from.node.set(
    PDFName.of("Annots"),
    context.obj([
      context.register(context.obj({ ...link, Dest: named })),
      context.register(context.obj({ ...link, A: { S: "GoTo", D: named } })),
      context.register(context.obj({ ...link, A: { S: "URI", URI: PDFString.of("https://example.org/") } })),
    ]),
  );
  return PDFDocument.load(await source.save());
}

function readNamedLinks(document: PDFDocument, index: number) {
  const annotations = document.getPage(index).node.Annots();
  if (!annotations) throw new Error("Expected link annotations");
  const direct = annotations.lookup(0, PDFDict).lookup(PDFName.of("Dest"));
  const action = annotations.lookup(1, PDFDict).lookup(PDFName.of("A"));
  const external = annotations.lookup(2, PDFDict).lookup(PDFName.of("A"), PDFDict);
  return [
    direct?.toString().trim(),
    action instanceof PDFDict ? action.lookup(PDFName.of("D"))?.toString().trim() : undefined,
    external.lookup(PDFName.of("URI"), PDFString).decodeText(),
  ];
}

describe("copyPagesWithLocalLinks", () => {
  it("avoids hidden duplicate pages through non-link annotation backlinks", async () => {
    const source = await PDFDocument.create();
    const page = source.addPage();
    const { context } = source;
    const note = context.obj({
      Type: "Annot",
      Subtype: "Text",
      P: page.ref,
      Rect: [0, 0, 20, 20],
      Contents: PDFString.of("Nota"),
    });
    page.node.set(PDFName.of("Annots"), context.obj([context.register(note)]));
    const output = await PDFDocument.create();
    for (const copied of await copyPagesWithLocalLinks(output, source, [0, 0])) {
      output.addPage(copied);
    }
    const result = await PDFDocument.load(await output.save());
    const pages = result.context.enumerateIndirectObjects().filter(([, obj]) => obj instanceof PDFDict && obj.get(PDFName.of("Type")) === PDFName.of("Page"));
    expect(pages).toHaveLength(2);
    for (const copied of result.getPages()) {
      const copiedNote = copied.node.Annots()?.lookup(0, PDFDict);
      expect(copiedNote?.get(PDFName.of("P"))).toBe(copied.ref);
      expect(copiedNote?.lookup(PDFName.of("Contents"), PDFString).decodeText()).toBe("Nota");
    }
    expect(note.get(PDFName.of("P"))).toBe(page.ref);
  });

  it.each(["name tree", "legacy"] as const)("remaps named destinations from a %s", async format => {
    const output = await PDFDocument.create();
    const source = await sourceWithNamedDestination(format);
    const otherSource = await sourceWithNamedDestination(format);
    for (const input of [source, otherSource]) {
      for (const page of await copyPagesWithLocalLinks(output, input, [1, 0])) output.addPage(page);
    }
    const result = await PDFDocument.load(await output.save());
    for (const index of [1, 3]) {
      const target = `[ ${result.getPage(index - 1).ref} /XYZ 18 22 null ]`;
      expect(readNamedLinks(result, index)).toEqual([target, target, "https://example.org/"]);
    }
  });

  it("drops local destinations to omitted pages without affecting external links", async () => {
    const output = await PDFDocument.create();
    for (const page of await copyPagesWithLocalLinks(output, await sourceWithNamedDestination("name tree"), [0])) {
      output.addPage(page);
    }
    const result = await PDFDocument.load(await output.save());
    expect(result.getPageCount()).toBe(1);
    expect(readNamedLinks(result, 0)).toEqual([undefined, undefined, "https://example.org/"]);
  });
});
