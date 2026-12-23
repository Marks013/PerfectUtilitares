import { inflateRawSync } from "node:zlib";
import { zipSync } from "fflate";
import { sheetBoundsProblem } from "./xlsx-sheet-bounds";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_FILE_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;

const MAX_ZIP_ENTRIES = 10_000;
const MAX_CENTRAL_DIRECTORY_BYTES = 16 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_ENTRY_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_EXPANSION_RATIO = 250;
const MAX_ENTRY_EXPANSION_RATIO = 500;
const MAX_ENTRY_NAME_BYTES = 512;

export type XlsxSecurityOptions = {
  strict?: boolean;
  allowInertPrinterSettings?: boolean;
  maxEntryUncompressedBytes?: number;
  maxTotalUncompressedBytes?: number;
};

function boundedLimit(value: number | undefined, ceiling: number) {
  return Number.isSafeInteger(value) && (value ?? 0) > 0
    ? Math.min(value as number, ceiling)
    : ceiling;
}

export class XlsxSecurityError extends Error {
  readonly code = "XLSX_UNSAFE";

  constructor(public readonly reason: string) {
    super(`A planilha XLSX foi recusada por segurança: ${reason}.`);
    this.name = "XlsxSecurityError";
  }
}

function invalid(reason: string): never {
  throw new XlsxSecurityError(reason);
}

function findEndOfCentralDirectory(bytes: Buffer) {
  const minimumOffset = Math.max(0, bytes.length - 22 - 65_535);
  for (let offset = bytes.length - 22; offset >= minimumOffset; offset -= 1) {
    if (bytes.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
    // Só vale a última assinatura: outros leitores a usam mesmo com o comprimento errado.
    return offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length ? offset : -1;
  }
  return -1;
}

function safeEntryName(nameBytes: Buffer, utf8: boolean) {
  if (!utf8 && nameBytes.some((byte) => byte > 0x7f)) {
    invalid("há nomes internos com codificação não suportada");
  }
  const name = nameBytes.toString("utf8").replaceAll("\\", "/");
  const segments = name.split("/");
  if (
    !name ||
    name.includes("\0") ||
    name.includes("�") ||
    name.startsWith("/") ||
    /^[a-z]:/i.test(name) ||
    segments.some(
      (segment, index) =>
        segment === "." ||
        segment === ".." ||
        (segment === "" && index !== segments.length - 1),
    )
  ) {
    invalid("há um caminho interno inválido ou suspeito");
  }
  return name;
}

function validateStrictProfile(name: string, size: number, allowPrinterSettings = false) {
  const normalized = name.toLowerCase();
  // Excel may save page setup separately. Only value-only readers may opt in;
  // they do not open the printer settings or pass the workbook to Office.
  if (allowPrinterSettings && size <= 64 * 1024 && /^xl\/printersettings\/printersettings[1-9]\d{0,5}\.bin$/.test(normalized)) return;
  if (
    normalized.endsWith(".bin") ||
    normalized === "xl/connections.xml" ||
    normalized.startsWith("xl/externallinks/") ||
    normalized.startsWith("xl/embeddings/") ||
    normalized.startsWith("xl/oleobjects/") ||
    normalized.startsWith("xl/activex/")
  ) {
    invalid(
      "macros, objetos incorporados, conexões e links externos não são aceitos",
    );
  }
}

type ArchiveEntry = {
  name: string;
  method: number;
  dataOffset: number;
  compressedSize: number;
  uncompressedSize: number;
};

function inspectXlsxArchive(bytes: Buffer, options: XlsxSecurityOptions) {
  const maxEntryUncompressedBytes = boundedLimit(
    options.maxEntryUncompressedBytes,
    MAX_ENTRY_UNCOMPRESSED_BYTES,
  );
  const maxTotalUncompressedBytes = boundedLimit(
    options.maxTotalUncompressedBytes,
    MAX_UNCOMPRESSED_BYTES,
  );
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== LOCAL_FILE_SIGNATURE) {
    invalid("o arquivo não possui uma assinatura ZIP/XLSX válida");
  }

  const eocdOffset = findEndOfCentralDirectory(bytes);
  if (eocdOffset < 0) invalid("o diretório central está ausente ou truncado");

  const diskNumber = bytes.readUInt16LE(eocdOffset + 4);
  const centralDisk = bytes.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = bytes.readUInt16LE(eocdOffset + 8);
  const entryCount = bytes.readUInt16LE(eocdOffset + 10);
  const centralSize = bytes.readUInt32LE(eocdOffset + 12);
  const centralOffset = bytes.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
    invalid("arquivos ZIP divididos em volumes não são aceitos");
  }
  if (
    entryCount === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  ) {
    invalid("a estrutura ZIP64 não é necessária nem aceita nesta importação");
  }
  if (entryCount === 0 || entryCount > MAX_ZIP_ENTRIES) {
    invalid(`a quantidade de itens internos excede ${MAX_ZIP_ENTRIES}`);
  }
  if (centralSize > MAX_CENTRAL_DIRECTORY_BYTES) {
    invalid("o diretório interno é excessivamente grande");
  }
  const centralEnd = centralOffset + centralSize;
  if (
    centralOffset < 4 ||
    centralEnd > eocdOffset ||
    centralEnd > bytes.length
  ) {
    invalid("o diretório central aponta para uma região inválida");
  }

  let cursor = centralOffset;
  let totalCompressed = 0;
  let totalUncompressed = 0;
  const names = new Set<string>();
  const requiredNames = new Set([
    "[Content_Types].xml",
    "_rels/.rels",
    "xl/workbook.xml",
  ]);
  const spans: Array<{ start: number; end: number }> = [];
  let usesLegacyPathSeparators = false;
  const entries: ArchiveEntry[] = [];

  for (let index = 0; index < entryCount; index += 1) {
    if (
      cursor + 46 > centralEnd ||
      bytes.readUInt32LE(cursor) !== CENTRAL_FILE_SIGNATURE
    ) {
      invalid("uma entrada do diretório central está truncada");
    }

    const versionMadeBy = bytes.readUInt16LE(cursor + 4);
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const diskStart = bytes.readUInt16LE(cursor + 34);
    const externalAttributes = bytes.readUInt32LE(cursor + 38);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const entryEnd = cursor + 46 + nameLength + extraLength + commentLength;

    if (
      entryEnd > centralEnd ||
      nameLength === 0 ||
      nameLength > MAX_ENTRY_NAME_BYTES
    ) {
      invalid("uma entrada interna possui tamanho ou nome inválido");
    }
    if (diskStart !== 0) invalid("uma entrada referencia outro volume ZIP");
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      invalid("uma entrada usa metadados ZIP64 não permitidos");
    }
    if (
      (flags & 0x0001) !== 0 ||
      (flags & 0x0040) !== 0 ||
      (flags & 0x2000) !== 0
    ) {
      invalid("conteúdo ZIP criptografado ou mascarado não é aceito");
    }
    if (method !== 0 && method !== 8) {
      invalid("há um método de compactação não suportado");
    }
    const unixMode = (externalAttributes >>> 16) & 0xf000;
    if (versionMadeBy >>> 8 === 3 && unixMode === 0xa000) {
      invalid("links simbólicos internos não são aceitos");
    }

    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    usesLegacyPathSeparators ||= nameBytes.includes(0x5c);
    const name = safeEntryName(nameBytes, (flags & 0x0800) !== 0);
    if (names.has(name)) invalid("há nomes internos duplicados");
    names.add(name);
    requiredNames.delete(name);
    if (options.strict) validateStrictProfile(name, uncompressedSize, options.allowInertPrinterSettings);

    if (uncompressedSize > maxEntryUncompressedBytes) {
      invalid("um item interno ultrapassa o limite descompactado permitido");
    }
    if (compressedSize === 0 && uncompressedSize > 0) {
      invalid("um item declara conteúdo sem tamanho compactado");
    }
    if (
      compressedSize > 0 &&
      uncompressedSize / compressedSize > MAX_ENTRY_EXPANSION_RATIO
    ) {
      invalid("um item possui razão de expansão excessiva");
    }
    if (method === 0 && compressedSize !== uncompressedSize) {
      invalid("um item armazenado possui tamanhos inconsistentes");
    }

    if (
      localOffset + 30 > centralOffset ||
      bytes.readUInt32LE(localOffset) !== LOCAL_FILE_SIGNATURE
    ) {
      invalid("uma entrada local está ausente ou fora da região de dados");
    }
    const localFlags = bytes.readUInt16LE(localOffset + 6);
    const localMethod = bytes.readUInt16LE(localOffset + 8);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataOffset + compressedSize;
    if (
      localFlags !== flags ||
      localMethod !== method ||
      localNameLength !== nameLength ||
      dataEnd > centralOffset ||
      !bytes
        .subarray(localOffset + 30, localOffset + 30 + localNameLength)
        .equals(nameBytes)
    ) {
      invalid("os metadados locais e centrais são inconsistentes");
    }

    spans.push({ start: localOffset, end: dataEnd });
    entries.push({ name, method, dataOffset, compressedSize, uncompressedSize });
    totalCompressed += compressedSize;
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalUncompressedBytes) {
      invalid("o conteúdo descompactado ultrapassa o limite permitido");
    }
    cursor = entryEnd;
  }

  if (cursor !== centralEnd)
    invalid("o diretório central contém dados inesperados");
  if (requiredNames.size > 0)
    invalid("faltam estruturas obrigatórias de uma planilha XLSX");
  if (
    totalCompressed === 0 ||
    totalUncompressed / totalCompressed > MAX_TOTAL_EXPANSION_RATIO
  ) {
    invalid("a razão total de expansão é excessiva");
  }

  spans.sort((left, right) => left.start - right.start);

  let previousSpan: (typeof spans)[number] | undefined;

  for (const currentSpan of spans) {
    if (previousSpan && currentSpan.start < previousSpan.end) {
      invalid("há regiões internas sobrepostas");
    }

    previousSpan = currentSpan;
  }

  return {
    entries,
    entryCount,
    totalCompressedBytes: totalCompressed,
    totalUncompressedBytes: totalUncompressed,
    usesLegacyPathSeparators,
  };
}

/** Confere a estrutura do ZIP. Para ler o conteúdo, use o arquivo devolvido por prepareXlsxArchive. */
export function validateXlsxArchive(
  bytes: Buffer,
  options: XlsxSecurityOptions = {},
) {
  const { entries: _entries, ...validation } = inspectXlsxArchive(bytes, options);
  return validation;
}

function inflateEntry(bytes: Buffer, entry: ArchiveEntry) {
  const data = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  if (entry.method === 0) return data;
  const mismatch = "um item interno não corresponde ao tamanho declarado";
  let result: { buffer: Buffer; engine: { bytesWritten: number } };
  try {
    result = inflateRawSync(data, {
      info: true,
      maxOutputLength: Math.max(1, entry.uncompressedSize),
    }) as unknown as typeof result;
  } catch {
    return invalid(mismatch);
  }
  if (result.buffer.length !== entry.uncompressedSize || result.engine.bytesWritten !== data.length) {
    invalid(mismatch);
  }
  return result.buffer;
}

/**
 * Descompacta cada item dentro do tamanho declarado e devolve um ZIP novo, só com o diretório
 * conferido. É este arquivo que vai para os leitores de planilha, nunca o enviado.
 */
export function prepareXlsxArchive(
  bytes: Buffer,
  options: XlsxSecurityOptions = {},
) {
  const { entries } = inspectXlsxArchive(bytes, options);
  const canonical: Record<string, Uint8Array> = Object.create(null);
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    const content = inflateEntry(bytes, entry);
    // O leitor descompacta .xml e .xml.rels, e a relação de uma planilha pode apontar para qualquer um.
    if (/\.(?:xml|rels)$/i.test(entry.name) && content.includes("sheetData")) {
      const problem = sheetBoundsProblem(content.toString("utf8"));
      if (problem) invalid(problem);
    }
    canonical[entry.name] = content;
  }
  // Sem compressão: o arquivo segue direto para o leitor, na memória, e comprimir só para descomprimir custava caro.
  return Buffer.from(zipSync(canonical, { level: 0 }));
}
