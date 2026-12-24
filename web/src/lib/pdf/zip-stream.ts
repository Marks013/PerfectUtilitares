import { pipeline, Readable } from "node:stream";
import { crc32, createDeflateRaw } from "node:zlib";
import { Zip, type ZipInputFile } from "fflate";

export type ZipSource = {
  name: string;
  /** Chamado só quando chega a vez da entrada. */
  open: () => Readable;
  mtime: Date;
  /** Permissões Unix do arquivo. */
  mode: number;
};

/**
 * Entrada cujos bytes comprimidos e CRC vêm do zlib do Node: o fflate só monta o ZIP.
 */
class NativeDeflateEntry implements ZipInputFile {
  readonly filename: string;
  readonly mtime: Date;
  readonly attrs: number;
  readonly os = 3; // Unix
  readonly compression = 8;
  /**
   * O fflate grava `flag << 1` nas opções do cabeçalho: 4 liga o bit 3 (tamanhos no
   * descritor) também no diretório central, que ele deixaria diferente do local.
   */
  readonly flag = 4;
  crc = 0;
  size = 0;
  ondata?: ZipInputFile["ondata"];

  constructor({ name, mtime, mode }: ZipSource) {
    this.filename = name;
    this.mtime = mtime;
    this.attrs = (mode << 16) >>> 0;
  }

  /** CRC e tamanho do conteúdo original, lidos pelo fflate no último pedaço. */
  measure(chunk: Buffer) {
    this.crc = crc32(chunk, this.crc);
    this.size += chunk.length;
  }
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
          entry.measure(chunk);
          yield chunk;
        }
      },
      createDeflateRaw({ level: 1 }),
      () => {}, // a falha chega pelo laço abaixo
    );
    for await (const chunk of compressed) {
      entry.ondata?.(null, chunk as Buffer<ArrayBuffer>, false);
      yield* ready.splice(0);
    }
    entry.ondata?.(null, new Uint8Array(0), true);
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
