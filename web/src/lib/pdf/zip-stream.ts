import { pipeline, Readable } from "node:stream";
import { createDeflateRaw } from "node:zlib";
import { Zip, ZipPassThrough } from "fflate";

export type ZipSource = {
  name: string;
  /** Chamado só quando chega a vez da entrada. */
  open: () => Readable;
  mtime: Date;
  /** Permissões Unix do arquivo. */
  mode: number;
};

/**
 * Entrada cujos bytes comprimidos vêm do zlib do Node, fora da thread principal:
 * o fflate só calcula o CRC e o tamanho do conteúdo e monta o ZIP.
 */
class NativeDeflateEntry extends ZipPassThrough {
  constructor({ name, mtime, mode }: ZipSource) {
    super(name);
    this.compression = 8;
    this.mtime = mtime;
    this.os = 3; // Unix
    this.attrs = (mode << 16) >>> 0;
  }

  protected process() {}
}

async function* zipChunks(sources: ZipSource[], onSource: (source: Readable) => void) {
  const ready: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    ready.push(chunk);
  });
  for (const source of sources) {
    const entry = new NativeDeflateEntry(source);
    zip.add(entry);
    const input = source.open();
    onSource(input);
    // PDFs já costumam ter streams compactados: nível 1.
    const compressed = pipeline(
      input,
      async function* measure(chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          entry.push(chunk as Buffer<ArrayBuffer>);
          yield chunk;
        }
      },
      createDeflateRaw({ level: 1 }),
      () => {}, // a falha chega pelo laço abaixo
    );
    for await (const chunk of compressed) {
      entry.ondata(null, chunk as Buffer<ArrayBuffer>, false);
      yield* ready.splice(0);
    }
    // Fecha o CRC e o tamanho antes do descritor que o fflate escreve no último pedaço.
    entry.push(new Uint8Array(0), true);
    entry.ondata(null, new Uint8Array(0), true);
    yield* ready.splice(0);
  }
  zip.end();
  yield* ready.splice(0);
}

/**
 * ZIP gerado sob demanda, com contrapressão: uma entrada por vez, lida só enquanto
 * o destino consome. Passa de 4 GiB com ZIP64.
 */
export function createZipStream(sources: ZipSource[]): Readable {
  let current: Readable | undefined;
  const output = Readable.from(
    zipChunks(sources, source => {
      current = source;
    }),
    { objectMode: false },
  );
  output.once("close", () => current?.destroy());
  return output;
}
