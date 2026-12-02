import path from "node:path";

const inherited = [
  "PATH", "SystemRoot", "WINDIR", "COMSPEC", "LANG", "LC_ALL", "LC_CTYPE", "LC_NUMERIC", "TZ",
  "FONTCONFIG_FILE", "FONTCONFIG_PATH", "TESSDATA_PREFIX",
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
