import { crc32, inflateRawSync } from "node:zlib";

// Leitura de ZIP com descompactação sob demanda. O unzipSync do fflate não confere CRC
// e corta em silêncio um item maior que o declarado, por isso a leitura é feita aqui.

export type ZipEntry = {
  name: string;
  dir: boolean;
  /** Tamanho descompactado declarado no diretório central. */
  size: number;
  modified: Date;
  /** Descompacta dentro do tamanho declarado e confere tamanho e CRC. */
  read(): Buffer;
};

export type ZipArchive = Map<string, ZipEntry>;

function invalid(): never {
  throw new Error("O arquivo compactado está corrompido, protegido por senha ou usa um formato não suportado.");
}

function dosDate(value: number) {
  const year = 1980 + (value >>> 25);
  // O escritor só aceita datas entre 1980 e 2099; data zerada vira 01/01/1980.
  if (((value >>> 21) & 15) === 0 || year > 2099) return new Date(1980, 0, 1);
  return new Date(year, ((value >>> 21) & 15) - 1, (value >>> 16) & 31, (value >>> 11) & 31, (value >>> 5) & 63, (value & 31) * 2);
}

function findEndOfCentralDirectory(bytes: Buffer) {
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 65_535); at -= 1) {
    if (bytes.readUInt32LE(at) === 0x06054b50) return at;
  }
  return invalid();
}

export function openZip(input: Uint8Array): ZipArchive {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const end = findEndOfCentralDirectory(bytes);
  const count = bytes.readUInt16LE(end + 10);
  const centralOffset = bytes.readUInt32LE(end + 16);
  const centralEnd = centralOffset + bytes.readUInt32LE(end + 12);
  // ZIP64 não é gerado pelo Office nem aceito nas importações.
  if (count === 0xffff || centralEnd > end) invalid();

  const archive: ZipArchive = new Map();
  let cursor = centralOffset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > centralEnd || bytes.readUInt32LE(cursor) !== 0x02014b50) invalid();
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const crc = bytes.readUInt32LE(cursor + 16);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const size = bytes.readUInt32LE(cursor + 24);
    const nameEnd = cursor + 46 + bytes.readUInt16LE(cursor + 28);
    const local = bytes.readUInt32LE(cursor + 42);
    // Cifrado (bits 0 e 6) ou método diferente de armazenado e deflate.
    if ((flags & 0x41) !== 0 || (method !== 0 && method !== 8)) invalid();
    if (local + 30 > centralOffset || bytes.readUInt32LE(local) !== 0x04034b50) invalid();
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    if (start + compressedSize > centralOffset) invalid();

    const name = bytes.toString("utf8", cursor + 46, nameEnd);
    const data = bytes.subarray(start, start + compressedSize);
    archive.set(name, {
      name,
      dir: name.endsWith("/"),
      size,
      modified: dosDate(bytes.readUInt32LE(cursor + 12)),
      read() {
        let content: Buffer;
        try {
          content = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, size) });
        } catch {
          return invalid();
        }
        if (content.length !== size || crc32(content) !== crc) invalid();
        return content;
      },
    });
    cursor = nameEnd + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
  }
  if (cursor !== centralEnd) invalid();
  return archive;
}
