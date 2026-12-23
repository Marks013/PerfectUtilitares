import { createReadStream } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";

const MAX_ENTRIES = 20_000;
const MAX_CENTRAL_DIRECTORY_BYTES = 16 * 1024 * 1024;
const MAX_OFFICE_EXPANDED_BYTES = 2 * 1024 * 1024 * 1024;

export class OfficeArchiveLimitError extends Error {}

type ArchiveEntry = { name: string; method: number; compressedSize: number; localOffset: number };

function ensure(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid ZIP structure");
}

function withinLimit(condition: boolean) {
  if (!condition) throw new OfficeArchiveLimitError();
}

async function readAt(file: FileHandle, position: number, length: number) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  ensure(bytesRead === length);
  return buffer;
}

/** The central directory, not the local headers, is what Office readers follow. */
async function readCentralDirectory(file: FileHandle) {
  const { size } = await file.stat();
  const tailStart = Math.max(0, size - 22 - 65_535);
  const tail = await readAt(file, tailStart, size - tailStart);
  let end = tail.length - 22;
  while (end >= 0 && tail.readUInt32LE(end) !== 0x06054b50) end -= 1;
  ensure(end >= 0);
  let entries = tail.readUInt16LE(end + 10);
  let length = tail.readUInt32LE(end + 12);
  let offset = tail.readUInt32LE(end + 16);
  if (entries === 0xffff || length === 0xffffffff || offset === 0xffffffff) {
    const locator = await readAt(file, tailStart + end - 20, 20);
    ensure(locator.readUInt32LE(0) === 0x07064b50);
    const record = await readAt(file, Number(locator.readBigUInt64LE(8)), 56);
    ensure(record.readUInt32LE(0) === 0x06064b50);
    entries = Number(record.readBigUInt64LE(32));
    length = Number(record.readBigUInt64LE(40));
    offset = Number(record.readBigUInt64LE(48));
  }
  withinLimit(entries <= MAX_ENTRIES && length <= MAX_CENTRAL_DIRECTORY_BYTES);
  ensure(offset + length <= size);
  return { entries, directory: await readAt(file, offset, length) };
}

function parseEntries(directory: Buffer, count: number) {
  const entries: ArchiveEntry[] = [];
  let cursor = 0;
  for (let index = 0; index < count; index += 1) {
    ensure(directory.readUInt32LE(cursor) === 0x02014b50);
    const method = directory.readUInt16LE(cursor + 10);
    let compressedSize = directory.readUInt32LE(cursor + 20);
    const uncompressedSize = directory.readUInt32LE(cursor + 24);
    let localOffset = directory.readUInt32LE(cursor + 42);
    const nameEnd = cursor + 46 + directory.readUInt16LE(cursor + 28);
    const extraEnd = nameEnd + directory.readUInt16LE(cursor + 30);
    ensure(method === 0 || method === 8);
    ensure((directory.readUInt16LE(cursor + 8) & 1) === 0 && extraEnd <= directory.length);
    for (let field = nameEnd; field + 4 <= extraEnd; field += 4 + directory.readUInt16LE(field + 2)) {
      if (directory.readUInt16LE(field) !== 1) continue;
      // ZIP64 stores only the overflowed values, in this order.
      let value = field + 4 + (uncompressedSize === 0xffffffff ? 8 : 0);
      if (compressedSize === 0xffffffff) {
        compressedSize = Number(directory.readBigUInt64LE(value));
        value += 8;
      }
      if (localOffset === 0xffffffff) localOffset = Number(directory.readBigUInt64LE(value));
    }
    const name = directory.toString("utf8", cursor + 46, nameEnd).replaceAll("\\", "/");
    entries.push({ name, method, compressedSize, localOffset });
    cursor = extraEnd + directory.readUInt16LE(cursor + 32);
  }
  return entries;
}

/**
 * Returns the entry names after expanding every entry within the limit. Declared
 * sizes can be forged or left empty, so the real output is what gets counted.
 */
export async function inspectOfficeArchive(filePath: string, maxExpandedBytes = MAX_OFFICE_EXPANDED_BYTES) {
  const file = await open(filePath, "r");
  try {
    const { entries: count, directory } = await readCentralDirectory(file);
    const entries = parseEntries(directory, count);
    let expanded = 0;
    const add = (bytes: number) => {
      expanded += bytes;
      withinLimit(expanded <= maxExpandedBytes);
    };
    for (const { method, compressedSize, localOffset } of entries) {
      const local = await readAt(file, localOffset, 30);
      ensure(local.readUInt32LE(0) === 0x04034b50);
      if (compressedSize === 0) continue;
      if (method === 0) {
        add(compressedSize);
        continue;
      }
      const start = localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      await pipeline(
        createReadStream(filePath, { start, end: start + compressedSize - 1 }),
        createInflateRaw(),
        async (chunks: AsyncIterable<Buffer>) => {
          for await (const chunk of chunks) add(chunk.length);
        },
      );
    }
    return new Set(entries.map((entry) => entry.name));
  } finally {
    await file.close();
  }
}
