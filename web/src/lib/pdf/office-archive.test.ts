import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { strToU8, Zip, ZipDeflate, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateOfficeArchive } from "./storage-core";

const LIMIT = 1024 * 1024;
const BIG = new Uint8Array(5 * 1024 * 1024);
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "perfect-office-archive-"));
});
afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

async function validate(bytes: Uint8Array) {
  const target = path.join(directory, "document.docx");
  await writeFile(target, bytes);
  return validateOfficeArchive(target, "docx", LIMIT);
}

function parts(extra: Record<string, Uint8Array> = {}) {
  return { "[Content_Types].xml": strToU8("<Types />"), "word/document.xml": strToU8("<document />"), ...extra };
}

/** Streaming writers leave the local header sizes empty and append a data descriptor. */
function streamed(files: Record<string, Uint8Array>) {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(chunk);
  });
  for (const [name, content] of Object.entries(files)) {
    const entry = new ZipDeflate(name);
    zip.add(entry);
    entry.push(content, true);
  }
  zip.end();
  return Buffer.concat(chunks);
}

/** Same archive with every central size and offset moved into ZIP64 records. */
function asZip64(bytes: Buffer) {
  const eocd = bytes.length - 22;
  const count = bytes.readUInt16LE(eocd + 10);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  const records: Buffer[] = [];
  for (let index = 0, cursor = centralOffset; index < count; index += 1) {
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const header = Buffer.from(bytes.subarray(cursor, cursor + 46 + nameLength));
    const extra = Buffer.alloc(28);
    extra.writeUInt16LE(1, 0);
    extra.writeUInt16LE(24, 2);
    extra.writeBigUInt64LE(BigInt(header.readUInt32LE(24)), 4);
    extra.writeBigUInt64LE(BigInt(header.readUInt32LE(20)), 12);
    extra.writeBigUInt64LE(BigInt(header.readUInt32LE(42)), 20);
    for (const offset of [20, 24, 42]) header.writeUInt32LE(0xffffffff, offset);
    header.writeUInt16LE(extra.length, 30);
    records.push(header, extra);
    cursor += 46 + nameLength + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
  }
  const central = Buffer.concat(records);
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(44n, 4);
  record.writeBigUInt64LE(BigInt(count), 24);
  record.writeBigUInt64LE(BigInt(count), 32);
  record.writeBigUInt64LE(BigInt(central.length), 40);
  record.writeBigUInt64LE(BigInt(centralOffset), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(centralOffset + central.length), 8);
  locator.writeUInt32LE(1, 16);
  const end = Buffer.from(bytes.subarray(eocd));
  end.writeUInt16LE(0xffff, 8);
  end.writeUInt16LE(0xffff, 10);
  end.writeUInt32LE(0xffffffff, 12);
  end.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([bytes.subarray(0, centralOffset), central, record, locator, end]);
}

const tooLarge = { code: "INVALID_DOCUMENT", message: "O documento contém uma estrutura interna fora dos limites." };

describe("Office upload expansion limit", () => {
  it("accepts complete archives, including data descriptors and ZIP64 records", async () => {
    for (const bytes of [Buffer.from(zipSync(parts())), streamed(parts()), asZip64(Buffer.from(zipSync(parts())))]) {
      await expect(validate(bytes)).resolves.toBeUndefined();
    }
  });

  it("counts entries whose local header declares no size", async () => {
    await expect(validate(streamed(parts({ "word/media/big.bin": BIG })))).rejects.toMatchObject(tooLarge);
  });

  it("measures the real expansion when the declared sizes are forged", async () => {
    const bytes = Buffer.from(zipSync(parts({ "word/media/big.bin": BIG })));
    for (let offset = 0; offset < bytes.length - 4; offset += 1) {
      const signature = bytes.readUInt32LE(offset);
      if (signature === 0x02014b50 && bytes.readUInt32LE(offset + 24) === BIG.length) bytes.writeUInt32LE(10, offset + 24);
      if (signature === 0x04034b50 && bytes.readUInt32LE(offset + 22) === BIG.length) bytes.writeUInt32LE(10, offset + 22);
    }
    await expect(validate(bytes)).rejects.toMatchObject(tooLarge);
  });

  it.each([
    ["not a ZIP", Buffer.from("PK\u0003\u0004 truncated")],
    ["missing central directory", Buffer.from(zipSync(parts())).subarray(0, 60)],
  ])("rejects an archive that is %s", async (_name, bytes) => {
    await expect(validate(bytes)).rejects.toMatchObject({ code: "INVALID_DOCUMENT" });
  });

  it("still requires the main document part", async () => {
    await expect(validate(Buffer.from(zipSync({ "[Content_Types].xml": strToU8("<Types />") })))).rejects.toMatchObject({
      message: "O arquivo não contém uma estrutura DOCX reconhecida.",
    });
  });
});
