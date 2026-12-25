export function triggerDownload(url: string, fileName?: string) {
  const link = document.createElement("a");
  link.href = url;
  if (fileName !== undefined) link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function downloadBlob(blob: Blob, fileName: string, revokeAfterMs = 1_000) {
  const url = URL.createObjectURL(blob);
  triggerDownload(url, fileName);
  globalThis.setTimeout(() => URL.revokeObjectURL(url), revokeAfterMs);
}
