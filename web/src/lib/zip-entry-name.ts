import path from "node:path";

// Use a portable key for extraction on case-insensitive systems. Keep the visible name.
export function uniqueZipEntryName(fileName: string, used: Set<string>) {
  const name = path.win32.basename(fileName).normalize("NFC");
  const ext = path.win32.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${stem}-${suffix++}${ext}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}
