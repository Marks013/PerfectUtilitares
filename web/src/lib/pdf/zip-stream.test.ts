import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { crc32 } from "node:zlib";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { createZipStream, type ZipSource } from "./zip-stream";

const mtime = new Date("2026-03-04T05:06:08Z");
const entry = (name: string, content: Buffer, open = () => Readable.from([content])): ZipSource => ({ name, open, mtime, mode: 0o100640 });

async function read(stream: Readable) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

describe("ZIP em fluxo", () => {
  it("preserva bytes, ordem e nomes com acentos marcados como UTF-8", async () => {
    const binary = randomBytes(300_000);
    const zip = await read(createZipStream([entry("Relatório de férias – ação.pdf", binary), entry("vazio.pdf", Buffer.alloc(0))]));
    const files = unzipSync(new Uint8Array(zip));
    expect(Object.keys(files)).toEqual(["Relatório de férias – ação.pdf", "vazio.pdf"]);
    expect(Buffer.from(files["Relatório de férias – ação.pdf"])).toEqual(binary);
    expect(files["vazio.pdf"]).toHaveLength(0);
    // CRC e tamanho do original no diretório central (o fflate não confere ao ler).
    const first = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(zip.readUInt32LE(first + 16)).toBe(crc32(binary));
    expect(zip.readUInt32LE(first + 24)).toBe(binary.length);
    // Sem o bit 11 o Explorador do Windows leria os acentos na página de código antiga.
    expect(zip.readUInt16LE(6) & 0x0800).toBe(0x0800);
    // Compactado (método 8), com os tamanhos no descritor, e permissões Unix no diretório central.
    expect(zip.readUInt16LE(8)).toBe(8);
    const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(zip[central + 5]).toBe(3);
    expect(zip.readUInt32LE(central + 38) >>> 16).toBe(0o100640);
    // O 7-Zip acusa "Headers Error" se o diretório central e o cabeçalho local discordam nas opções.
    expect(zip.readUInt16LE(central + 8)).toBe(zip.readUInt16LE(6));
  });

  it("só lê a origem na medida em que a saída é consumida", async () => {
    let produced = 0;
    const open = () =>
      Readable.from(
        (function* () {
          for (let index = 0; index < 500; index += 1) {
            produced += 1;
            yield randomBytes(64 * 1024);
          }
        })(),
        { objectMode: false, highWaterMark: 64 * 1024 },
      );
    const stream = createZipStream([entry("grande.pdf", Buffer.alloc(0), open)]);
    await new Promise<void>(resolve => stream.once("readable", () => resolve()));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(produced).toBeLessThan(60);
    stream.destroy();
  });

  it("propaga a falha de leitura e não abre as entradas seguintes", async () => {
    let opened = false;
    const failing = () =>
      new Readable({
        read() {
          this.destroy(new Error("disco indisponível"));
        },
      });
    const next = () => {
      opened = true;
      return Readable.from([Buffer.from("x")]);
    };
    const stream = createZipStream([entry("a.pdf", Buffer.alloc(0), failing), entry("b.pdf", Buffer.alloc(0), next)]);
    await expect(read(stream)).rejects.toThrow("disco indisponível");
    expect(opened).toBe(false);
  });

  it("encerra a origem em andamento quando o download é cancelado", async () => {
    const source = Readable.from(
      (function* () {
        for (;;) yield randomBytes(64 * 1024);
      })(),
      { objectMode: false },
    );
    const stream = createZipStream([entry("infinito.pdf", Buffer.alloc(0), () => source)]);
    await new Promise<void>(resolve => stream.once("data", () => resolve()));
    stream.destroy();
    await expect.poll(() => source.destroyed).toBe(true);
  });
});
