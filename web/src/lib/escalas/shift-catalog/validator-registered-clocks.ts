import { prisma } from "@/lib/prisma";
import type { TurnoClockMarks } from "./contracts";
import { markingKey, turnoClockWorkMinutes } from "./domain";

/** Match the registered geometry, independent of each module's code namespace. */
export async function registeredReducedClockKeys(clocks: readonly TurnoClockMarks[]): Promise<Set<string>> {
  const candidates = new Map<string, string>();
  for (const marks of clocks) {
    const [first, second] = turnoClockWorkMinutes(marks);
    const total = first + second;
    if (total <= 0 || total > 360) continue;
    const key = markingKey(marks);
    candidates.set(marks.join(" "), key);
    if (marks[2] === "00:00" && marks[3] === "00:00") candidates.set(marks.slice(0, 2).join(" "), key);
  }
  const keys = [...candidates.keys()];
  const registered = new Set<string>();
  for (let offset = 0; offset < keys.length; offset += 250) {
    const rows = await prisma.codigoJornada.findMany({
      where: { horariosNormalizado: { in: keys.slice(offset, offset + 250) } },
      select: { horariosNormalizado: true },
    });
    for (const row of rows) {
      const key = candidates.get(row.horariosNormalizado);
      if (key !== undefined) registered.add(key);
    }
  }
  return registered;
}
