/** Altera o diretório central de um ZIP de teste: simula arquivo corrompido, cifrado ou de método desconhecido. */
export function tamperZip(
  zip: Uint8Array,
  name: string,
  field: "crc" | "flags" | "method" | "size",
  value?: number,
) {
  const bytes = Buffer.from(zip);
  for (let at = bytes.indexOf("PK\x01\x02", 0, "latin1"); at >= 0; at = bytes.indexOf("PK\x01\x02", at + 4, "latin1")) {
    if (bytes.toString("utf8", at + 46, at + 46 + bytes.readUInt16LE(at + 28)) !== name) continue;
    if (field === "crc") bytes.writeUInt32LE((bytes.readUInt32LE(at + 16) ^ 1) >>> 0, at + 16);
    if (field === "flags") bytes.writeUInt16LE(value ?? 1, at + 8);
    if (field === "method") bytes.writeUInt16LE(value ?? 12, at + 10);
    if (field === "size") bytes.writeUInt32LE(value ?? 10, at + 24);
    return bytes;
  }
  throw new Error(`Item ausente no ZIP de teste: ${name}`);
}
