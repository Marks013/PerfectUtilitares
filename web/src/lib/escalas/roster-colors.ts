/** Day states only: neither Sunday nor a person's role overrides a saved cell code. */
export const ROSTER_STATE_COLORS = ["#FFFFFF", "#86EFAC", "#DBEAFE", "#FCD34D", "#F3E8FF", "#FEE2E2", "#F1F5F9", "#FDBA74"] as const;
export const ROSTER_STATE_TEXT = "#1E293B";
export const ROSTER_COLOR_LEGEND = "Cores: F verde; ENC azul; FE amarelo; AF lilás; NP rosa. Domingo só no cabeçalho; cargo na identificação.";

export function rosterStateIndex(code: string, approvedHolidayRest = false): number {
  if (code === "F" && approvedHolidayRest) return 7;
  return code === "F" || code === "F*"
    ? 1
    : code === "ENC"
      ? 2
      : code === "FE" || code === "FE*"
        ? 3
        : code === "AF"
          ? 4
          : code === "NP"
            ? 5
            : ["X", "FV"].includes(code)
              ? 6
              : 0;
}

export function rosterCellColors(code: string, approvedHolidayRest = false) {
  return { backgroundColor: ROSTER_STATE_COLORS[rosterStateIndex(code, approvedHolidayRest)], color: ROSTER_STATE_TEXT };
}

export function rosterPdfColor(code: string, approvedHolidayRest = false): [number, number, number] {
  const hex = ROSTER_STATE_COLORS[rosterStateIndex(code, approvedHolidayRest)];
  return [1, 3, 5].map(start => Number.parseInt(hex.slice(start, start + 2), 16) / 255) as [number, number, number];
}
