import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultPresenceTheme } from "@/lib/presence/schema";
import { DELETE, GET, PATCH, POST } from "./route";

const db = vi.hoisted(() => ({
  auth: vi.fn(),
  photo: vi.fn(),
  findMany: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  deleteMany: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: db.auth }));
vi.mock("@/lib/api/security", async original => ({
  ...(await original<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    presenceInvitationTemplate: db,
    presenceCoverPhoto: { findFirst: db.photo },
  },
}));

const template = {
  name: "Festa no jardim",
  theme: { ...defaultPresenceTheme, coverPhotoId: "cmockvalidphoto1234567890", zoom: 150 },
  content: { description: "Festa", venueName: "Jardim", venueAddress: "Rua das Rosas" },
};
const identity = { id: "cmocktemplate123456789012", updatedAt: "2026-12-01T00:00:00.000Z" };
const request = (method: string, data: unknown, origin = "http://localhost") =>
  new Request("http://localhost/api/admin/presencas/modelos", {
    method,
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(data),
  });

describe("modelos de convite por empresa", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.auth.mockResolvedValue({ user: { id: "owner", tenantId: "empresa", role: "ADMIN", status: "ACTIVE" } });
    db.photo.mockResolvedValue({ id: template.theme.coverPhotoId });
  });

  it("lista apenas dados dos modelos da empresa, sem os bytes da foto", async () => {
    db.findMany.mockResolvedValue([{ ...template, ...identity }]);
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ ...template, ...identity }]);
    expect(db.findMany.mock.calls[0][0].where).toEqual({ tenantId: "empresa" });
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("salva a foto validada e exclui texto e telefone no modo visual", async () => {
    db.create.mockResolvedValue(identity);
    const response = await POST(
      request("POST", {
        ...template,
        content: null,
        theme: { ...template.theme, whatsappPhone: "5544999991111", signature: "Assinatura", welcomeTitle: "Privado" },
      }),
    );
    expect(response.status).toBe(201);
    const data = db.create.mock.calls[0][0].data;
    expect(db.photo.mock.calls[0][0].where).toEqual({ tenantId: "empresa", id: template.theme.coverPhotoId });
    expect(data).toMatchObject({ tenantId: "empresa", name: template.name, coverPhotoId: template.theme.coverPhotoId });
    expect(data.theme.whatsappPhone).toBeUndefined();
    expect(data.theme.signature).toBeUndefined();
    expect(data.theme.welcomeTitle).toBeNull();
  });

  it("exige foto própria, origem válida e rejeita listas de convidados no modelo", async () => {
    db.photo.mockResolvedValue(null);
    expect((await POST(request("POST", template))).status).toBe(409);
    expect((await POST(request("POST", template, "https://outro.test"))).status).toBe(403);
    expect((await POST(request("POST", { ...template, guests: [] }))).status).toBe(400);
    expect(db.create).not.toHaveBeenCalled();
  });

  it("apenas atualiza ou exclui a versão aberta da mesma empresa", async () => {
    db.update.mockResolvedValue({ ...identity, ...template });
    const response = await PATCH(request("PATCH", { ...identity, ...template }));
    expect(response.status).toBe(200);
    expect(db.update.mock.calls[0][0].data.content).toEqual(template.content);
    const where = { tenantId: "empresa", id: identity.id, updatedAt: new Date(identity.updatedAt) };
    expect(db.update.mock.calls[0][0].where).toEqual(where);
    db.deleteMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    expect((await DELETE(request("DELETE", identity))).status).toBe(409);
    expect((await DELETE(request("DELETE", identity))).status).toBe(200);
    expect(db.deleteMany).toHaveBeenCalledWith({ where });
  });

  it("nega administração sem empresa ou sem perfil administrativo", async () => {
    db.auth.mockResolvedValueOnce({ user: { id: "a", role: "ADMIN", status: "ACTIVE" } });
    expect((await GET()).status).toBe(403);
    db.auth.mockResolvedValueOnce({ user: { id: "a", role: "USER", status: "ACTIVE", tenantId: "empresa" } });
    expect((await POST(request("POST", template))).status).toBe(403);
    expect(db.findMany).not.toHaveBeenCalled();
    expect(db.create).not.toHaveBeenCalled();
  });
});
