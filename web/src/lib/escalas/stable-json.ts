export function stableEscalaJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableEscalaJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableEscalaJson(v)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
