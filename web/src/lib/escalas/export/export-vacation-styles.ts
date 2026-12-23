/* Estilos da aba de sugestão de férias, acrescentados à folha de estilos da planilha de escala. */
const NAVY = "243B53",
  INK = "1E293B",
  LINE = "C3CBD5",
  GREEN = "1B7F4D",
  REST = "3E4C59",
  SOFT = "52606D";
const HOLIDAY = "FBD160",
  BAND = "D9E2EC",
  ABSENCE = "E4E9F7",
  ABSENCE_TEXT = "3F4C8C",
  UNKNOWN = "FFF3D6",
  UNKNOWN_TEXT = "9A5B00";

type Look = {
  size?: number;
  color?: string;
  bold?: boolean;
  italic?: boolean;
  fill?: string;
  border?: "bottom" | "box";
  align?: "center" | "left";
  shrink?: boolean;
};

function append(styles: string, tag: string, items: string[]) {
  const open = new RegExp(`<${tag} count="(\\d+)">`).exec(styles);
  if (!open) throw new Error(`Estilos sem a seção ${tag}`);
  const base = Number(open[1]);
  return { base, styles: styles.replace(open[0], `<${tag} count="${base + items.length}">`).replace(`</${tag}>`, `${items.join("")}</${tag}>`) };
}

const rgb = (color: string) => `rgb="FF${color}"`;
const side = (name: string, color?: string, weight = "thin") => (color ? `<${name} style="${weight}"><color ${rgb(color)}/></${name}>` : `<${name}/>`);
const solid = (color: string) => `<fill><patternFill patternType="solid"><fgColor ${rgb(color)}/><bgColor ${rgb(color)}/></patternFill></fill>`;

export function vacationStyles(base: string) {
  const looks = {
    title: { size: 18, bold: true, color: NAVY },
    subtitle: { size: 11, color: SOFT },
    hint: { italic: true, color: SOFT },
    note: { color: SOFT, align: "left" },
    heading: { size: 11, bold: true, color: NAVY, border: "bottom", align: "left" },
    headingGap: { border: "bottom" },
    weekday: { bold: true, color: NAVY, align: "center" },
    weekdayHoliday: { bold: true, color: NAVY, fill: HOLIDAY, align: "center" },
    day: { size: 12, bold: true, color: NAVY, border: "bottom", align: "center" },
    dayHoliday: { size: 12, bold: true, color: NAVY, fill: HOLIDAY, border: "bottom", align: "center" },
    role: { color: SOFT, align: "left", shrink: true },
    registration: { color: SOFT, align: "left" },
    name: { size: 11, align: "left", shrink: true },
    cell: { align: "center" },
    warning: { size: 11, bold: true, color: "B91C1C" },
    legendStart: { bold: true, color: "FFFFFF", fill: GREEN, align: "center" },
    legendRest: { bold: true, color: REST, border: "box", align: "center" },
    legendAbsence: { bold: true, color: ABSENCE_TEXT, fill: ABSENCE, align: "center" },
    legendUnknown: { bold: true, color: UNKNOWN_TEXT, fill: UNKNOWN, align: "center" },
    legendHoliday: { fill: HOLIDAY },
  } satisfies Record<string, Look>;
  const entries = Object.entries(looks) as [keyof typeof looks, Look][];

  const fonts = append(
    base,
    "fonts",
    entries.map(
      ([, look]) =>
        `<font>${look.bold ? "<b/>" : ""}${look.italic ? "<i/>" : ""}<sz val="${look.size ?? 10}"/><color ${rgb(look.color ?? INK)}/><name val="Calibri"/><family val="2"/></font>`,
    ),
  );
  const colors = [...new Set(entries.flatMap(([, look]) => (look.fill ? [look.fill] : [])))];
  const fills = append(fonts.styles, "fills", colors.map(solid));
  const borders = append(fills.styles, "borders", [
    `<border>${side("left")}${side("right")}${side("top")}${side("bottom", NAVY, "medium")}</border>`,
    `<border>${side("left", LINE)}${side("right", LINE)}${side("top", LINE)}${side("bottom", LINE)}</border>`,
  ]);
  const formats = append(
    borders.styles,
    "cellXfs",
    entries.map(([, look], index) => {
      const border = look.border ? borders.base + (look.border === "box" ? 1 : 0) : 0;
      return (
        `<xf numFmtId="0" fontId="${fonts.base + index}" fillId="${look.fill ? fills.base + colors.indexOf(look.fill) : 0}" borderId="${border}" xfId="0" applyAlignment="1">` +
        `<alignment vertical="center"${look.align ? ` horizontal="${look.align}"` : ""}${look.align === "left" ? ' indent="1"' : ""}${look.shrink ? ' shrinkToFit="1"' : ""}/></xf>`
      );
    }),
  );
  const id = Object.fromEntries(entries.map(([name], index) => [name, formats.base + index])) as Record<keyof typeof looks, number>;

  // Formatação condicional: o Excel só aceita bordas finas e não troca fonte nem tamanho.
  const differential: string[] = [];
  const rule = ({ color, bold, fill, sides }: { color?: string; bold?: boolean; fill?: string; sides?: string }) => {
    differential.push(
      `<dxf>${color || bold ? `<font>${bold ? "<b/>" : ""}${color ? `<color ${rgb(color)}/>` : ""}</font>` : ""}` +
        `${fill ? solid(fill) : ""}<border>${side("left", sides)}${side("right", sides)}${side("top", sides)}${side("bottom", sides ?? LINE)}</border></dxf>`,
    );
    return differential.length - 1;
  };
  const states = (holiday: boolean) => ({
    rest: rule({ color: REST, bold: true, fill: holiday ? HOLIDAY : undefined }),
    absence: rule({ color: ABSENCE_TEXT, bold: true, fill: holiday ? HOLIDAY : ABSENCE }),
    unknown: rule({ color: UNKNOWN_TEXT, bold: true, fill: holiday ? HOLIDAY : UNKNOWN }),
    title: rule({ color: NAVY, bold: true, fill: holiday ? HOLIDAY : BAND }),
    blank: rule({ fill: holiday ? HOLIDAY : undefined }),
  });
  const rules = {
    start: rule({ color: "FFFFFF", bold: true, fill: GREEN, sides: "FFFFFF" }),
    plain: states(false),
    holiday: states(true),
  };
  // O esquema do Office exige dxfs depois de cellStyles.
  const styles = formats.styles.replace("</styleSheet>", `<dxfs count="${differential.length}">${differential.join("")}</dxfs></styleSheet>`);
  return {
    styles,
    title: id.title,
    subtitle: id.subtitle,
    hint: id.hint,
    note: id.note,
    heading: id.heading,
    headingGap: id.headingGap,
    weekday: id.weekday,
    weekdayHoliday: id.weekdayHoliday,
    day: id.day,
    dayHoliday: id.dayHoliday,
    role: id.role,
    registration: id.registration,
    name: id.name,
    cell: id.cell,
    warning: id.warning,
    legend: { start: id.legendStart, rest: id.legendRest, absence: id.legendAbsence, unknown: id.legendUnknown, holiday: id.legendHoliday },
    rules,
  };
}

export type VacationStyles = ReturnType<typeof vacationStyles>;
