import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "./route";
import { dbFake } from "@/test/db-fake";

const hoisted = vi.hoisted(() => ({ guard: vi.fn(), limit: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: hoisted.guard }));
vi.mock("@/lib/api/security", async original => ({ ...(await original<typeof import("@/lib/api/security")>()), enforcePersistentRateLimit: hoisted.limit }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const models = dbFake.models;
const calls = {
  ...hoisted,
  user: models.User.first,
  policy: models.EscalaModuleAccessPolicy.first,
  session: models.EscalaModuleSession.first,
  find: models.EscalaWorkforce.first,
  create: models.EscalaWorkforce.create,
  update: models.EscalaWorkforce.updateAndCount,
  audit: models.AuditLog.create,
  catalogFind: models.GlobalShiftCatalogEntry.first,
  catalogList: models.GlobalShiftCatalogEntry.all,
  catalogCreate: models.GlobalShiftCatalogEntry.create,
  payrollReferenceFind: models.EscalaPayrollShiftReference.first,
  payrollReferenceList: models.EscalaPayrollShiftReference.all,
};

const admin = { tenantId: "t1", userId: "u1", admin: true };
const operator = { tenantId: "t1", userId: null, admin: false, moduleSessionId: "s1" };
const origin = "http://localhost";
const url = `${origin}/api/escalas/workforce`;
const fpre = (secondRegistration = "0008") =>
  [
    '"0001","-","Empresa sintética","Pág.:","1"',
    '"Quadro de Horários"',
    '"","Nome","Cargo","Horário"',
    '"02.01 , FILIAL, SETOR"',
    '"Horário:","0026","-","Diurno"',
    '"0007","-","Pessoa A","Operador","08:00","-","12:00","13:00","-","17:24"',
    '"Sábado:","08:00","-","12:00","13:00","-","17:24"',
    '"03.01 , FILIAL, SETOR"',
    '"Horário:","0027","-","Diurno"',
    `"${secondRegistration}","-","Pessoa B","Operador","00:00","-","00:00","00:00","-","00:00"`,
    '"Sábado:","00:00","-","00:00","00:00","-","00:00"',
  ].join("\r\n");
const employeeDetails = [
  { branchCode: "02", registration: "0007", sex: "F", activeFrom: "2026-12-01" },
  { branchCode: "03", registration: "0008", sex: "M", activeFrom: "2026-12-01" },
];
const eightTwentyFour = { code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044, archivedAt: null };

function upload(command: object, file = fpre()) {
  const body = new FormData();
  body.set("file", new File([file], "equipe.csv", { type: "text/csv" }));
  body.set("command", JSON.stringify(command));
  return new Request(url, { method: "POST", headers: { origin }, body });
}

function manual(command: object) {
  return new Request(url, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(command) });
}

function nominalSession(capabilities = ["employee.manage"]) {
  return {
    id: "s1",
    tenantId: "t1",
    operatorId: "o",
    permissionVersion: 1,
    accessPolicyVersion: 1,
    createdAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + 60_000),
    revokedAt: null,
    operator: {
      id: "o",
      tenantId: "t1",
      active: true,
      permissionVersion: 1,
      branchGrants: [{ tenantId: "t1", operatorId: "o", branchCode: "02", active: true, capabilities }],
    },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  models.GlobalShiftCatalogSequence.first.mockResolvedValue({ nextCode: 1510 });
  models.GlobalShiftCatalogSequence.updateFirst.mockResolvedValue({ id: "global" });
  calls.guard.mockResolvedValue({ ok: true, actor: admin });
  calls.limit.mockResolvedValue(null);
  calls.user.mockResolvedValue({ id: "u1", tenantId: "t1", status: "ACTIVE", role: "ADMIN", securityVersion: 1 });
  calls.policy.mockResolvedValue({ tenantId: "t1", mode: "SCOPED", version: 1 });
  calls.session.mockResolvedValue(nominalSession());
  calls.find.mockResolvedValue(null);
  calls.catalogList.mockResolvedValue([eightTwentyFour]);
  calls.payrollReferenceFind.mockResolvedValue(null);
  calls.payrollReferenceList.mockResolvedValue([]);
  calls.create.mockImplementation(async ({ data }) => {
    calls.find.mockResolvedValue(data);
    return data;
  });
  calls.update.mockImplementation(async ({ data }) => {
    calls.find.mockResolvedValue(data);
    return 1;
  });
});

describe("base global de Escalas por HTTP", () => {
  it("exige os códigos de dias úteis e sábado; revalida o catálogo ao confirmar sem mudar horários", async () => {
    const command = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "1", employeeDetails };
    const mixed = fpre().replace('"Sábado:","08:00","-","12:00","13:00","-","17:24"', '"Sábado:","07:00","-","13:00","00:00","-","00:00"');
    calls.payrollReferenceList.mockResolvedValue([{ code: 992, markings: "08:00 14:00 00:00 00:00" }]);
    const incomplete = await POST(upload(command, mixed));
    expect(incomplete.status).toBe(200);
    const { preview: blocked } = await incomplete.json();
    expect(blocked).toMatchObject({ canApply: false, missingJourneyCodes: ["07:00 13:00 00:00 00:00"] });
    const apply = { ...command, action: "IMPORT_APPLY", expectedRevision: 0 };
    const refused = await POST(upload({ ...apply, impactHash: blocked.impactHash }, mixed));
    expect(refused.status).toBe(422);
    expect(calls.create).not.toHaveBeenCalled();

    calls.payrollReferenceList.mockResolvedValue([{ code: 993, markings: "07:00 13:00 00:00 00:00" }]);
    const { preview } = await (await POST(upload(command, mixed))).json();
    expect(preview).toMatchObject({ canApply: true });
    expect(preview).not.toHaveProperty("missingJourneyCodes");
    calls.catalogList.mockResolvedValue([{ ...eightTwentyFour, code: 1509 }]);
    expect((await POST(upload({ ...apply, impactHash: preview.impactHash }, mixed))).status).toBe(409);
    expect(calls.create).not.toHaveBeenCalled();

    const { preview: refreshed } = await (await POST(upload(command, mixed))).json();
    const accepted = await POST(upload({ ...apply, impactHash: refreshed.impactHash }, mixed));
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ revision: 1, changed: true });
    expect(calls.create.mock.lastCall?.[0].data.snapshot.people[0].employee.sourceSchedule).toMatchObject({
      code: "0026",
      weekday: "08:00-12:00 / 13:00-17:24",
      saturday: "07:00-13:00 / 00:00-00:00",
    });
    expect(calls.catalogCreate).not.toHaveBeenCalled();
  });

  it("confere e grava todas as filiais em uma revisão mesmo com mais de 250 pessoas em uma delas", async () => {
    const lines = fpre().split("\r\n");
    const additional = Array.from({ length: 250 }, (_, index) => String(100 + index).padStart(5, "0"));
    const firstRow = lines[5],
      saturdayRow = lines[6];
    lines.splice(7, 0, ...additional.flatMap(registration => [firstRow.replace('"0007"', `"${registration}"`), saturdayRow]));
    const file = lines.join("\r\n");
    const command = {
      action: "IMPORT_PREVIEW",
      purpose: "EMPLOYEES",
      sourceCompanyCode: "0001",
      employeeDetails: [...employeeDetails, ...additional.map(registration => ({ ...employeeDetails[0], registration }))],
    };
    const reviewed = await POST(upload(command, file));
    expect(reviewed.status).toBe(200);
    const { preview } = await reviewed.json();
    expect(preview).toMatchObject({
      revision: 0,
      canApply: true,
      rowCount: 252,
      branchCodes: ["02", "03"],
      impactByBranch: [
        { branchCode: "02", added: 251 },
        { branchCode: "03", added: 1 },
      ],
    });
    expect(calls.create).not.toHaveBeenCalled();
    const apply = { ...command, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: preview.impactHash };
    const applied = await POST(upload(apply, file));
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({ revision: 1, changed: true });
    const people = calls.create.mock.calls[0][0].data.snapshot.people;
    expect(people).toHaveLength(252);
    expect(people.filter((person: { branchCode: string }) => person.branchCode === "02")).toHaveLength(251);
    expect(people).toContainEqual(expect.objectContaining({ branchCode: "03", employee: expect.objectContaining({ registration: "0008" }) }));
    expect(people).toContainEqual(expect.objectContaining({ branchCode: "02", employee: expect.objectContaining({ registration: "00100" }) }));
    expect((await POST(upload(apply, file))).status).toBe(409);
    expect(calls.create).toHaveBeenCalledOnce();
    expect(calls.update).not.toHaveBeenCalled();
  });

  it("explica como corrigir um relatório vazio e aceita o CSV de equipe em seguida", async () => {
    const command = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "0001", employeeDetails };
    const empty = await POST(upload(command, ""));
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toMatchObject({
      code: "ESCALA_IMPORT_FILE",
      message: "O arquivo está vazio. Exporte de novo e selecione o novo arquivo.",
    });
    const correct = await POST(upload(command));
    expect(correct.status).toBe(200);
    expect(await correct.json()).toMatchObject({ preview: { impactHash: expect.any(String) } });
    expect(calls.create).not.toHaveBeenCalled();
    expect(calls.update).not.toHaveBeenCalled();
  });

  it("lista todos os problemas de equipe por linha e filial sem expor o conteúdo das linhas", async () => {
    const command = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "0001" };
    const response = await POST(upload(command, fpre().replaceAll(/"(Pessoa [AB])","Operador"/g, '"$1",""')));
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error).toMatchObject({
      code: "ESCALA_WORKFORCE_INCOMPLETE_TEAM",
      message: expect.stringMatching(/^Linha 6: .*cargo/i),
      details: {
        issues: [
          { line: 6, branchCode: "02", message: expect.stringContaining("Cargo em branco") },
          { line: 10, branchCode: "03", message: expect.stringContaining("Cargo em branco") },
        ],
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/Pessoa [AB]/);
    expect(calls.create).not.toHaveBeenCalled();
    expect(calls.update).not.toHaveBeenCalled();
  });

  it("não permite cadastro de horário pelo operador e registra novo código permanente pelo administrador", async () => {
    const importCommand = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "0001", employeeDetails };
    const { preview } = await (await POST(upload(importCommand))).json();
    expect((await POST(upload({ ...importCommand, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: preview.impactHash }))).status).toBe(200);
    calls.guard.mockResolvedValue({ ok: true, actor: operator });
    const command = { action: "CREATE_BRANCH_SHIFT", branchCode: "02", expectedRevision: 1, markings: ["09:00", "13:00", "14:00", "18:00"], confirm: true };
    expect((await POST(manual(command))).status).toBe(403);
    calls.session.mockResolvedValue(nominalSession(["employee.manage", "shift.manage"]));
    expect((await POST(manual({ ...command, branchCode: "03" }))).status).toBe(403);
    expect((await POST(manual(command))).status).toBe(403);
    expect(calls.payrollReferenceFind).not.toHaveBeenCalled();
    expect(calls.catalogCreate).not.toHaveBeenCalled();
    calls.guard.mockResolvedValue({ ok: true, actor: admin });
    const result = await POST(manual(command));
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      revision: 2,
      changed: true,
      clockRegistration: "CREATED",
      catalogEntry: { code: 1510, markings: command.markings },
    });
    expect(calls.payrollReferenceFind).toHaveBeenCalledExactlyOnceWith({
      where: { markings: { in: [command.markings.join(" ")] } },
      select: { code: true },
    });
    expect(calls.catalogCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        code: 1510,
        firstIn: 540,
        firstOut: 780,
        secondIn: 840,
        secondOut: 1080,
      }),
    });
    calls.catalogList.mockResolvedValue([{ code: 1510, firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1080, archivedAt: null }]);
    const duplicate = await POST(manual({ ...command, expectedRevision: 2 }));
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({
      revision: 2,
      changed: false,
      clockRegistration: "ALREADY_AVAILABLE",
      catalogEntry: { code: 1510, markings: command.markings },
    });
    expect(calls.payrollReferenceFind).toHaveBeenCalledOnce();
    expect(calls.catalogCreate).toHaveBeenCalledOnce();
    calls.guard.mockResolvedValue({ ok: true, actor: operator });
    const after = await (await GET(new Request(`${url}?branchCode=02`))).json();
    expect(after.catalogs).toEqual([
      expect.objectContaining({ branchCode: "02", shifts: expect.arrayContaining([expect.objectContaining({ name: "09:00 13:00 14:00 18:00" })]) }),
    ]);
    expect((await GET(new Request(`${url}?branchCode=03`))).status).toBe(403);
  });

  it("habilita horário existente na filial via POST admin, sem atribuir; operador não habilita", async () => {
    const importCommand = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "0001", employeeDetails };
    const { preview } = await (await POST(upload(importCommand))).json();
    expect((await POST(upload({ ...importCommand, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: preview.impactHash }))).status).toBe(200);
    const configUrl = `${url}?branchCode=02`;
    const before = await (await GET(new Request(configUrl))).json();
    const command = {
      action: "ADD_BRANCH_SHIFT",
      branchCode: "02",
      expectedRevision: 1,
      catalogCode: 1510,
      expectedMarkings: ["09:00", "13:00", "14:00", "18:00"],
      confirm: true,
    };
    calls.catalogFind.mockResolvedValue({ code: 1510, firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1080, archivedAt: null });
    calls.guard.mockResolvedValueOnce({ ok: true, actor: operator });
    calls.session.mockResolvedValue(nominalSession(["employee.manage", "shift.manage"]));
    expect((await POST(manual(command))).status).toBe(403);
    expect(calls.catalogFind).not.toHaveBeenCalled();
    const result = await POST(manual(command));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ revision: 2, changed: true });
    const after = await (await GET(new Request(configUrl))).json();
    expect(after.people).toEqual(before.people);
    expect(after.catalogs[0].shifts).toEqual([
      ...before.catalogs[0].shifts,
      expect.objectContaining({
        name: "09:00 13:00 14:00 18:00",
      }),
    ]);
  });

  it("aplica o horário padrão da filial pelo operador com as duas capacidades e não altera a referência FPRE136", async () => {
    const importCommand = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "0001", employeeDetails };
    const { preview } = await (await POST(upload(importCommand))).json();
    expect((await POST(upload({ ...importCommand, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: preview.impactHash }))).status).toBe(200);
    calls.guard.mockResolvedValue({ ok: true, actor: operator });
    const configUrl = `${url}?branchCode=02`;
    const before = await (await GET(new Request(configUrl))).json();
    const command = {
      action: "SET_PERSON_SHIFT",
      branchCode: "02",
      expectedRevision: 1,
      registration: "0007",
      catalogCode: 1510,
      expectedMarkings: ["09:00", "13:00", "14:00", "18:00"],
    };
    calls.catalogFind.mockResolvedValue({ code: 1510, firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1080, archivedAt: null });
    calls.find.mockClear();
    expect((await POST(manual(command))).status).toBe(403);
    calls.session.mockResolvedValue(nominalSession(["employee.manage", "shift.manage"]));
    expect((await POST(manual({ ...command, branchCode: "03" }))).status).toBe(403);
    expect(calls.find).not.toHaveBeenCalled();
    const result = await POST(manual(command));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ revision: 2, changed: true });
    const after = await (await GET(new Request(configUrl))).json();
    const shiftId = after.people[0].employee.fixedImportedShiftId;
    expect(shiftId).toMatch(/^global-clock-[a-f0-9]{24}$/);
    expect(after.people[0].employee).toMatchObject({
      shiftIds: [shiftId],
      originalShiftIds: [shiftId],
      fixedImportedShiftId: shiftId,
      sourceSchedule: before.people[0].employee.sourceSchedule,
    });
    expect(after.catalogs[0].shifts).toEqual([...before.catalogs[0].shifts, expect.objectContaining({ id: shiftId, name: "09:00 13:00 14:00 18:00" })]);
    expect(calls.catalogCreate).not.toHaveBeenCalled();
    expect(await (await POST(manual({ ...command, expectedRevision: 2 }))).json()).toEqual({ revision: 2, changed: false });
    expect(calls.update).toHaveBeenCalledOnce();
  });

  it("reads revision zero before initialization, only for the operator's branch", async () => {
    calls.guard.mockResolvedValue({ ok: true, actor: operator });
    const response = await GET(new Request(`${url}?branchCode=02`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revision: 0, people: [], catalogs: [], absences: [] });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect((await GET(new Request(`${url}?branchCode=03`))).status).toBe(403);
    expect(calls.find).toHaveBeenCalledTimes(1);
    expect(calls.create).not.toHaveBeenCalled();
  });

  it("requires only missing admission and sex before creating the team and does not ask again on reimport", async () => {
    const command = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "0001" };
    expect((await POST(upload({ action: command.action, purpose: command.purpose }))).status).toBe(409);
    expect((await POST(upload({ ...command, sourceCompanyCode: "0002" }))).status).toBe(422);
    const pending = await POST(upload(command));
    expect(pending.status).toBe(200);
    const { preview: incomplete } = await pending.json();
    expect(incomplete).toMatchObject({
      canApply: false,
      missingEmployeeDetails: [
        { branchCode: "02", registration: "0007", needsSex: true, needsAdmission: true },
        { branchCode: "03", registration: "0008", needsSex: true, needsAdmission: true },
      ],
    });
    expect((await POST(upload({ ...command, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: incomplete.impactHash }))).status).toBe(422);
    const { sex, ...withoutSex } = employeeDetails[1];
    const partial = await POST(upload({ ...command, employeeDetails: [employeeDetails[0], withoutSex] }));
    expect((await partial.json()).preview).toMatchObject({
      canApply: false,
      missingEmployeeDetails: [{ registration: "0008", needsSex: true, needsAdmission: false }],
    });
    const previewResponse = await POST(upload({ ...command, employeeDetails }));
    expect(previewResponse.status).toBe(200);
    const { preview } = await previewResponse.json();
    expect(preview).toMatchObject({ revision: 0, branchCodes: ["02", "03"], rowCount: 2, canApply: true, changed: true });
    expect(calls.create).not.toHaveBeenCalled();
    const apply = { ...command, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: preview.impactHash };
    expect((await POST(upload({ ...apply, employeeDetails }, fpre().replace("Pessoa A", "Pessoa alterada")))).status).toBe(409);
    expect((await POST(upload({ ...apply, employeeDetails: [employeeDetails[0], { ...employeeDetails[1], sex: sex === "M" ? "F" : "M" }] }))).status).toBe(409);
    expect((await POST(upload({ ...apply, employeeDetails: [employeeDetails[0], { ...employeeDetails[1], branchCode: "02" }] }))).status).toBe(422);
    const applied = await POST(upload({ ...apply, employeeDetails }));
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({ revision: 1, changed: true });
    expect(calls.create).toHaveBeenCalledExactlyOnceWith({
      select: { tenantId: true },
      data: expect.objectContaining({
        tenantId: "t1",
        revision: 1,
        snapshot: expect.objectContaining({
          sourceCompanyCode: "1",
          people: expect.arrayContaining([
            expect.objectContaining({
              branchCode: "03",
              employee: expect.objectContaining({ activeFrom: "2026-12-01", sex: "M", registration: "0008", shiftIds: [], scheduleMode: "UNTIMED" }),
            }),
          ]),
        }),
      }),
    });
    expect(await (await GET(new Request(`${url}?branchCode=02`))).json()).toMatchObject({ sourceCompanyCode: "1" });
    expect((await POST(upload({ ...command, sourceCompanyCode: "0002" }, fpre().replace('"0001","-"', '"0002","-"')))).status).toBe(422);
    expect((await POST(upload(command, fpre().replace('"0001","-"', '"0002","-"')))).status).toBe(422);
    const repeated = await (await POST(upload(command))).json();
    expect(repeated.preview).toMatchObject({ revision: 1, canApply: true, changed: false });
    const same = await POST(upload({ ...apply, expectedRevision: 1, impactHash: repeated.preview.impactHash }));
    expect(await same.json()).toEqual({ revision: 1, changed: false });
    expect(calls.update).not.toHaveBeenCalled();
  });

  it("does not remove omitted people until an administrator confirms the specific preview", async () => {
    const command = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "1" };
    const lines = fpre().split("\r\n");
    const extra = lines[5].replace('"0007"', '"0009"');
    const full = [...lines.slice(0, 7), extra, lines[6], ...lines.slice(7)].join("\r\n");
    const initialCommand = { ...command, employeeDetails: [...employeeDetails, { ...employeeDetails[0], registration: "0009" }] };
    const { preview: initial } = await (await POST(upload(initialCommand, full))).json();
    expect((await POST(upload({ ...initialCommand, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: initial.impactHash }, full))).status).toBe(200);
    const { preview } = await (await POST(upload(command))).json();
    expect(preview).toMatchObject({ requiresRemovalConfirmation: true, impactByBranch: [{ branchCode: "02", removed: 1 }] });
    const apply = { ...command, action: "IMPORT_APPLY", expectedRevision: 1, impactHash: preview.impactHash };
    expect((await POST(upload(apply))).status).toBe(409);
    expect(calls.update).not.toHaveBeenCalled();
    expect((await POST(upload({ ...apply, confirmRemovals: true }, full))).status).toBe(409);
    expect(calls.update).not.toHaveBeenCalled();
    expect((await POST(upload({ ...apply, confirmRemovals: true }))).status).toBe(200);
    expect(calls.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: expect.objectContaining({
          snapshot: expect.objectContaining({
            people: expect.arrayContaining([expect.objectContaining({ listed: false, employee: expect.objectContaining({ registration: "0009" }) })]),
          }),
        }),
      }),
    );
  });

  it("recognizes a verified empty origin for transfer but does not infer one from omission or a bare heading", async () => {
    const command = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "1" };
    const initialCommand = { ...command, employeeDetails };
    const { preview: initial } = await (await POST(upload(initialCommand))).json();
    expect((await POST(upload({ ...initialCommand, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: initial.impactHash }))).status).toBe(200);
    const lines = fpre().split("\r\n");
    const destination = [...lines.slice(7), lines[5], lines[6]];
    const fileFor = (section: string[]) => [...lines.slice(0, 3), ...section, ...destination].join("\r\n");
    expect((await POST(upload(command, fileFor([])))).status).toBe(422);
    expect((await POST(upload(command, fileFor(lines.slice(3, 4))))).status).toBe(400);
    const transfer = fileFor(lines.slice(3, 5));
    const { preview } = await (await POST(upload(command, transfer))).json();
    expect(preview).toMatchObject({
      requiresRemovalConfirmation: true,
      branchCodes: ["02", "03"],
      impactByBranch: [
        { branchCode: "02", transferredOut: 1 },
        { branchCode: "03", transferredIn: 1 },
      ],
    });
    const apply = { ...command, action: "IMPORT_APPLY", expectedRevision: 1, impactHash: preview.impactHash, confirmRemovals: true };
    expect((await POST(upload(apply, transfer))).status).toBe(200);
    calls.guard.mockResolvedValue({ ok: true, actor: operator });
    expect(await (await GET(new Request(`${url}?branchCode=02`))).json()).toEqual({
      revision: 2,
      people: [],
      catalogs: [expect.objectContaining({ branchCode: "02" })],
      absences: [],
    });
  });

  it("requests missing registrations before creating the base and denies import by nominal operators", async () => {
    const command = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "0001" };
    const response = await POST(upload(command, fpre("")));
    expect(response.status).toBe(200);
    const { preview } = await response.json();
    expect(preview).toMatchObject({ canApply: false, missingRegistrations: [{ line: 10, branchCode: "03", resolved: false }] });
    const apply = { ...command, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: preview.impactHash };
    expect((await POST(upload(apply, fpre("")))).status).toBe(422);
    expect(calls.create).not.toHaveBeenCalled();
    const corrected = { ...command, employeeDetails, registrationCorrections: [{ line: 10, registration: "0008" }] };
    const { preview: fixed } = await (await POST(upload(corrected, fpre("")))).json();
    expect(fixed).toMatchObject({ canApply: true, missingRegistrations: [{ line: 10, branchCode: "03", resolved: true }] });
    calls.guard.mockResolvedValue({ ok: true, actor: operator });
    expect((await POST(upload(corrected, fpre("")))).status).toBe(403);
    expect(calls.create).not.toHaveBeenCalled();
  });

  it("allows manual registration only inside the assigned branch and does not create a second identity", async () => {
    const command = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "0001", employeeDetails };
    const { preview } = await (await POST(upload(command))).json();
    expect((await POST(upload({ ...command, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: preview.impactHash }))).status).toBe(200);
    calls.guard.mockResolvedValue({ ok: true, actor: operator });
    const person = {
      action: "CREATE_PERSON",
      expectedRevision: 1,
      registration: "0010",
      name: "Pessoa C",
      sector: "Caixa",
      role: "Operador",
      activeFrom: "2026-12-01",
      sex: "M",
      branchCode: "02",
    };
    expect((await POST(manual({ ...person, sex: undefined }))).status).toBe(422);
    expect((await POST(manual({ ...person, branchCode: "03" }))).status).toBe(403);
    expect((await POST(manual({ ...person, registration: "7" }))).status).toBe(409);
    const created = await POST(manual(person));
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual({ revision: 2, changed: true });
    expect((await POST(manual({ ...person, action: "UPDATE_PERSON", newRegistration: "0011" }))).status).toBe(422);
    const correction = { action: "UPDATE_PERSON", expectedRevision: 2, registration: person.registration, branchCode: "02", sex: "F" };
    expect((await POST(manual(correction))).status).toBe(403);
    calls.guard.mockResolvedValue({ ok: true, actor: admin });
    expect((await POST(manual(correction))).status).toBe(200);
    const current = await (await GET(new Request(`${url}?branchCode=02`))).json();
    expect(current.people).toContainEqual(
      expect.objectContaining({ employee: expect.objectContaining({ registration: "0010", sex: "F", activeFrom: "2026-12-01" }) }),
    );
  });

  it("guarda a jornada escolhida no cadastro manual e na ficha e só aceita horário com a duração dela", async () => {
    const command = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "0001", employeeDetails };
    const { preview } = await (await POST(upload(command))).json();
    expect((await POST(upload({ ...command, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: preview.impactHash }))).status).toBe(200);
    const saved = async () =>
      (await (await GET(new Request(`${url}?branchCode=02`))).json()).people.find(
        (person: { employee: { registration: string } }) => person.employee.registration === "0010",
      ).employee;
    const person = {
      action: "CREATE_PERSON",
      expectedRevision: 1,
      registration: "0010",
      name: "Pessoa C",
      sector: "Caixa",
      role: "Operador",
      activeFrom: "2026-12-01",
      sex: "M",
      branchCode: "02",
    };
    expect((await POST(manual({ ...person, journey: "30H" }))).status).toBe(422);
    expect((await POST(manual({ ...person, journey: "24H" }))).status).toBe(200);
    expect(await saved()).toMatchObject({ journey: "24H" });

    const change = { action: "UPDATE_PERSON", expectedRevision: 2, registration: "0010", branchCode: "02" };
    expect((await POST(manual({ ...change, journey: "40H" }))).status).toBe(200);
    expect(await saved()).toMatchObject({ journey: "40H", weeklyHours: 40, weeklyHoursMode: "INDIVIDUAL" });
    calls.catalogFind.mockResolvedValue({ code: 1510, firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1104, archivedAt: null });
    const wrongClock = await POST(
      manual({
        action: "SET_PERSON_SHIFT",
        branchCode: "02",
        expectedRevision: 3,
        registration: "0010",
        catalogCode: 1510,
        expectedMarkings: ["09:00", "13:00", "14:00", "18:24"],
      }),
    );
    expect(wrongClock.status).toBe(422);
    expect(await wrongClock.json()).toMatchObject({ error: { code: "ESCALA_WORKFORCE_JOURNEY_SHIFT" } });

    expect((await POST(manual({ ...change, expectedRevision: 3, journey: "42H" }))).status).toBe(200);
    const standard = await saved();
    expect(standard.journey).toBeUndefined();
    expect(standard).toMatchObject({ weeklyHours: 42, weeklyHoursMode: "BRANCH" });
  });

  it("updates only confirmed matching people from FPRE129 after an administrator previews the file", async () => {
    const team = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "1", employeeDetails };
    const { preview: initial } = await (await POST(upload(team))).json();
    expect((await POST(upload({ ...team, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: initial.impactHash }))).status).toBe(200);
    const demographics = [
      "001,Empresa sintética,02/12/2026,Pág.,1",
      "Relação de Empregados",
      "",
      "Cad.,Nome,Admissão,D.Nascim.,Idade,Menor",
      ...[
        ["02", "F", "7"],
        ["03", "F", "8"],
        ["04", "M", "9"],
      ].flatMap(([branch, sex, registration]) => [
        `Filial:,${branch},-,Unidade sintética`,
        `Sexo:,${sex},-,Descrição`,
        `${registration},Pessoa sintética,01/01/2020,01/01/1990,36,`,
        "Total de Maiores do Sexo:,1",
        "Total de Menores do Sexo:,0",
        "Total da Filial:,1",
      ]),
      "Total Geral:,3",
      "FPRE129.COL",
    ].join("\r\n");
    const action = { action: "IMPORT_PREVIEW", purpose: "DEMOGRAPHICS" };
    calls.guard.mockResolvedValueOnce({ ok: true, actor: operator });
    expect((await POST(upload(action, demographics))).status).toBe(403);
    expect((await POST(upload(action, demographics.replace(/^001/, "002")))).status).toBe(422);
    const response = await POST(upload(action, demographics));
    expect(response.status).toBe(200);
    const { preview } = await response.json();
    expect(preview).toMatchObject({ canApply: true, rowCount: 3, matchedCount: 2, unmatchedCount: 1, updatedCount: 1 });
    expect(calls.update).not.toHaveBeenCalled();
    const apply = { ...action, action: "IMPORT_APPLY", expectedRevision: 1, impactHash: preview.impactHash };
    expect((await POST(upload(apply, demographics.replace("02/12/2026", "03/12/2026")))).status).toBe(409);
    expect((await POST(upload(apply, demographics))).status).toBe(200);
    const { people } = await (await GET(new Request(`${url}?branchCode=03`))).json();
    expect(people).toEqual([
      expect.objectContaining({
        employee: expect.objectContaining({
          registration: "0008",
          sex: "F",
          activeFrom: "2026-12-01",
          maxConsecutiveSundays: 1,
          sundayRestRule: "PROTECTIVE",
        }),
      }),
    ]);
    expect(calls.audit).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "IMPORT_FPRE129" }) });
  });

  it("imports an open FPHI105 event only after team confirmation and permits a branch operator to record the return", async () => {
    const absenceCsv = [
      "0001,Empresa sintética,Pág.:,1,FPHI105",
      "Período :,01/12/2026,a,31/12/2026",
      '"02.01 , FILIAL, SETOR"',
      "Empresa,Tipo,Cadastro,Nome,Função,Admissão,Afastamento,CID,Situação,Término,Dias",
      '"0001","1","0007","Pessoa A","Operador","01/12/2026","09/12/2026","","","2","Férias","","999"',
    ].join("\r\n");
    const absence = { action: "IMPORT_PREVIEW", purpose: "ABSENCES" };
    expect((await POST(upload(absence, absenceCsv))).status).toBe(409);
    expect(calls.create).not.toHaveBeenCalled();
    const team = { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode: "0001", employeeDetails };
    const { preview } = await (await POST(upload(team))).json();
    expect((await POST(upload({ ...team, action: "IMPORT_APPLY", expectedRevision: 0, impactHash: preview.impactHash }))).status).toBe(200);
    const invalidRow = absenceCsv.split("\r\n").at(-1)?.replace("09/12/2026", "99/12/2026").replace("Pessoa A", "Nome privado");
    const partial = await POST(upload(absence, [absenceCsv, invalidRow, invalidRow].join("\r\n")));
    expect(partial.status).toBe(200);
    const problem = await partial.json();
    expect(problem.preview).toMatchObject({
      rowCount: 1,
      ignoredRowCount: 2,
      canApply: true,
      ignoredRows: [
        { line: 6, message: expect.stringContaining("Data de início inválida") },
        { line: 7, message: expect.stringContaining("Data de início inválida") },
      ],
    });
    expect(JSON.stringify(problem)).not.toContain("Nome privado");
    expect(calls.update).not.toHaveBeenCalled();
    const reportPreview = await POST(upload(absence, absenceCsv));
    expect(reportPreview.status).toBe(200);
    const { preview: events } = await reportPreview.json();
    expect(events).toMatchObject({ revision: 1, openRowCount: 1, rowCount: 1, recordsByBranch: [{ branchCode: "02", rowCount: 1, openRowCount: 1 }] });
    expect((await POST(upload({ ...absence, action: "IMPORT_APPLY", expectedRevision: 1, impactHash: events.impactHash }, absenceCsv))).status).toBe(200);
    calls.guard.mockResolvedValue({ ok: true, actor: operator });
    const ownBranch = () => GET(new Request(`${url}?branchCode=02`));
    expect((await (await ownBranch()).json()).absences).toMatchObject([{ registration: "0007", startDate: "2026-12-09", endDate: null }]);
    const returned = await POST(
      manual({ action: "SET_RETURN_DATE", branchCode: "02", registration: "0007", expectedRevision: 2, startDate: "2026-12-09", returnDate: "2026-12-12" }),
    );
    expect(returned.status).toBe(200);
    expect(await returned.json()).toMatchObject({ revision: 3, drafts: { updated: 0, blocked: [], failed: [] } });
    expect((await (await ownBranch()).json()).absences).toMatchObject([{ registration: "0007", startDate: "2026-12-09", endDate: "2026-12-11" }]);
  });
});
