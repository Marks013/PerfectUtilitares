import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dbFake, uniqueViolation } from "@/test/db-fake";
import { publishUnimedBranches } from "./publisher-branches";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

type Row = { active: boolean; cnpj: string; code: string; id: string; name: string };

type Where = { id?: string; OR: [{ code: { in: string[] } }, { cnpj: { in: string[] } }]; code: { notIn: string[] } };

/** In-memory table that enforces the two unique keys of the real one. */
function branchTable(initial: Array<Pick<Row, "cnpj" | "code" | "id">>) {
  const rows: Row[] = initial.map(row => ({ ...row, active: true, name: row.code }));
  const assertUnique = () => {
    for (const field of ["code", "cnpj"] as const) {
      if (new Set(rows.map(row => row[field])).size !== rows.length) throw uniqueViolation(field);
    }
  };
  const { UnimedBranch } = dbFake.models;
  UnimedBranch.all.mockImplementation(async ({ where }: { where: Where }) => {
    const [{ code }, { cnpj }] = where.OR;
    return rows.filter(row => code.in.includes(row.code) || cnpj.in.includes(row.cnpj)).map(row => ({ ...row }));
  });
  UnimedBranch.updateFirst.mockImplementation(async ({ data, where }: { data: Partial<Row>; where: { id: string } }) => {
    const row = rows.find(({ id }) => id === where.id);
    if (!row) return null;
    Object.assign(row, data);
    assertUnique();
    return row;
  });
  UnimedBranch.create.mockImplementation(async ({ data }: { data: Omit<Row, "active" | "id"> }) => {
    const row = { active: true, cnpj: data.cnpj, code: data.code, id: `novo-${data.code}`, name: data.name };
    rows.push(row);
    assertUnique();
    return row;
  });
  UnimedBranch.updateAndCount.mockImplementation(async ({ where }: { where: Where }) => {
    const left = rows.filter(row => row.active && !where.code.notIn.includes(row.code));
    for (const row of left) row.active = false;
    return left.length;
  });
  const publish = (branches: Array<{ code: string; cnpj: string }>) => db.transaction(tx => publishUnimedBranches(tx, "tenant-1", branches));
  return { publish, rows };
}

describe("publishUnimedBranches", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
  });

  it("creates new branches and deactivates those that left the import", async () => {
    const { publish, rows } = branchTable([{ cnpj: "1", code: "MATRIZ", id: "a" }]);
    const ids = await publish([{ cnpj: "2", code: "BIG" }]);
    expect(ids).toEqual(new Map([["BIG", "novo-BIG"]]));
    expect(rows).toMatchObject([
      { active: false, id: "a" },
      { active: true, code: "BIG" },
    ]);
  });

  it("renames the same branch when its file comes with another name", async () => {
    const { publish, rows } = branchTable([{ cnpj: "1", code: "ICARAIMA", id: "a" }]);
    expect(await publish([{ cnpj: "1", code: "LOJA ICARAIMA" }])).toEqual(new Map([["LOJA ICARAIMA", "a"]]));
    expect(rows).toEqual([{ active: true, cnpj: "1", code: "LOJA ICARAIMA", id: "a", name: "LOJA ICARAIMA" }]);
  });

  it("keeps the branch when only its CNPJ was corrected", async () => {
    const { publish, rows } = branchTable([{ cnpj: "1", code: "MATRIZ", id: "a" }]);
    expect(await publish([{ cnpj: "9", code: "MATRIZ" }])).toEqual(new Map([["MATRIZ", "a"]]));
    expect(rows[0].cnpj).toBe("9");
  });

  it("follows the CNPJ when two files swap names", async () => {
    const { publish } = branchTable([
      { cnpj: "1", code: "A", id: "a" },
      { cnpj: "2", code: "B", id: "b" },
    ]);
    expect(
      await publish([
        { cnpj: "2", code: "A" },
        { cnpj: "1", code: "B" },
      ]),
    ).toEqual(
      new Map([
        ["A", "b"],
        ["B", "a"],
      ]),
    );
  });

  it("frees the code of an old branch that is no longer imported", async () => {
    const { publish, rows } = branchTable([
      { cnpj: "1", code: "A", id: "a" },
      { cnpj: "2", code: "B", id: "b" },
    ]);
    expect(await publish([{ cnpj: "2", code: "A" }])).toEqual(new Map([["A", "b"]]));
    expect(rows[0]).toMatchObject({ active: false, cnpj: "1", code: "A (1)", id: "a" });
  });

  it("names both files when they carry the same CNPJ", async () => {
    const { publish, rows } = branchTable([]);
    await expect(
      publish([
        { cnpj: "1", code: "MATRIZ" },
        { cnpj: "1", code: "COPIA" },
      ]),
    ).rejects.toMatchObject({
      code: "DUPLICATE_BRANCH_CNPJ",
      message: expect.stringContaining("MATRIZ e COPIA"),
    });
    expect(rows).toEqual([]);
  });
});
