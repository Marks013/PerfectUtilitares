import path from "node:path";

const inherited = [
  "PATH",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_NUMERIC",
  "TZ",
  "FONTCONFIG_FILE",
  "FONTCONFIG_PATH",
  "TESSDATA_PREFIX",
] as const;

export function officeProcessEnvironment(workDirectory: string): NodeJS.ProcessEnv {
  // Document parsers only need tool discovery, locale, fonts and OCR data.
  // This limits env exposure; it is not filesystem or network isolation.
  const env: Record<string, string> = {};
  for (const key of inherited) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return {
    ...env,
    NODE_ENV: "production",
    HOME: workDirectory,
    TMPDIR: workDirectory,
    TMP: workDirectory,
    TEMP: workDirectory,
    XDG_CACHE_HOME: path.join(workDirectory, "cache"),
  };
}

const toolInherited = [
  ...inherited,
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CACHE_HOME",
  "LD_LIBRARY_PATH",
  "OMP_THREAD_LIMIT",
  "PYTHONDONTWRITEBYTECODE",
] as const;

/**
 * qpdf, Ghostscript, Poppler and OCRmyPDF read files sent by users, so they do
 * not receive the database password, the e-mail key or the other secrets.
 * This limits env exposure; it is not filesystem or network isolation.
 */
export function toolProcessEnvironment(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of toolInherited) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, NODE_ENV: process.env.NODE_ENV };
}
