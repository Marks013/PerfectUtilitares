import { describe, expect, it } from "vitest";
import { presenceEventCreateSchema, presenceEventUpdateSchema } from "@/lib/presence/schema";
import { parsePresenceTheme } from "@/lib/presence/theme";
import { applyTemplate, templateData, templateUpdate } from "@/lib/presence/invitation-template";
import { presenceStateContractSchema } from "@/lib/presence/public-contract";
import type { PresenceEventDetail } from "./presence-admin-model";
import { applyDesign, eventInstant, eventLocalTime, invitationDesigns, invitationDraft, invitationPayload, validateInvitation } from "./presence-editor-model";

const original = {
  id: "event-1",
  eventSlug: "chale-do-lago",
  title: "Chalé do Lago",
  description: "Traga uma foto.",
  startsAt: "2027-08-03T00:30:12.000Z",
  confirmationDeadline: "2027-07-30T18:00:00.000Z",
  timeZone: "America/Sao_Paulo",
  reminderAt: "2027-07-26T16:00:00.000Z",
  retentionUntil: "2028-01-01T20:00:00.000Z",
  theme: { preset: "ELEGANT", cover: "NONE", accent: "GOLD", welcomeTitle: "Um encontro" },
} as PresenceEventDetail;

describe("editor de convites", () => {
  it("reutiliza só a aparência por padrão, inclusive foto e enquadramento, sem trocar textos e contato", () => {
    const draft = invitationDraft(original);
    const theme = {
      ...draft.theme,
      zoom: 180,
      focusX: 39,
      focusY: 0,
      signature: "Família",
      whatsappPhone: "5544999999000",
      coverPhotoId: "cmockvalidphoto1234567890",
    };
    const data = templateData({ ...draft, theme }, "Jardim", false);
    const model = templateUpdate.parse({ ...data, id: "cmocktemplate123456789012", updatedAt: "2026-12-01T00:00:00.000Z" });
    expect(model.content).toBeNull();
    expect(model.theme.whatsappPhone).toBeUndefined();
    expect(applyTemplate({ ...draft.theme, signature: "Outro", whatsappPhone: "5544999998888" }, model)).toMatchObject({
      theme: { zoom: 180, focusX: 39, focusY: 0, coverPhotoId: theme.coverPhotoId, signature: "Outro", whatsappPhone: "5544999998888" },
    });
    const full = templateData({ ...draft, theme }, "Completo", true);
    expect(full.content).toEqual({ description: original.description, venueName: "", venueAddress: "" });
    expect(full.theme.signature).toBe("Família");
    expect(applyDesign(theme, invitationDesigns[1]).coverPhotoId).toBeUndefined();
  });

  it("impede WhatsApp incompleto e mapa sem endereço e aceita somente controles de capa válidos", () => {
    const draft = invitationDraft(original);
    const theme = { ...draft.theme, showMap: true, whatsappPhone: "55" };
    expect(validateInvitation({ ...draft, theme })?.page).toBe("options");
    theme.whatsappPhone = "5544999990000";
    expect(validateInvitation({ ...draft, theme })?.page).toBe("content");
    expect(validateInvitation({ ...draft, theme, venueAddress: "Rua das Flores" })).toBeNull();
    for (const invalid of [{ zoom: 95 }, { zoom: 255 }, { focusX: -1 }, { focusY: 101 }, { coverPhotoId: "/etc" }, { whatsappPhone: "55&text=abc" }]) {
      expect(presenceEventUpdateSchema.safeParse({ theme: { ...theme, ...invalid } }).success).toBe(false);
    }
  });
  it.each(invitationDesigns)("mantém os textos e o modelo $name do cadastro à visualização", design => {
    const draft = invitationDraft(original);
    draft.theme = applyDesign({ ...draft.theme, signature: "Até lá!", dressCode: "Social", directions: "Entrada lateral" }, design);
    const creation = presenceEventCreateSchema.parse(invitationPayload(draft));
    const stored = parsePresenceTheme(JSON.parse(JSON.stringify(creation.theme)));
    expect(stored).toEqual(draft.theme);
    expect(presenceStateContractSchema.shape.event.shape.theme.parse(stored)).toMatchObject({
      welcomeTitle: "Um encontro",
      dressCode: "Social",
      signature: "Até lá!",
      directions: "Entrada lateral",
      accent: design.accent,
      cover: design.cover,
      layout: design.layout,
    });
    expect(stored).not.toHaveProperty("name");
  });

  it("envia somente as mudanças sem rearmar lembretes ou arredondar horários", () => {
    const draft = invitationDraft(original);
    const updated = { ...draft, theme: { ...draft.theme, signature: "Até logo" } };
    const patch = invitationPayload(updated, draft);
    expect(patch).toEqual({ theme: updated.theme });
    expect(presenceEventUpdateSchema.parse(patch).theme).toEqual(updated.theme);
    expect(invitationPayload({ ...draft, reminderAt: "" }, draft)).toEqual({ reminderAt: null });
    expect(invitationPayload({ ...draft, description: "" }, draft)).toEqual({ description: "" });
  });

  it("mantém o fuso do evento mesmo na virada do dia", () => {
    const value = eventLocalTime(original.startsAt, original.timeZone);
    expect(value).toBe("2027-08-02T21:30");
    expect(eventInstant(value, original.timeZone)).toBe("2027-08-03T00:30:00.000Z");
    expect(eventInstant(value, "America/Manaus")).toBe("2027-08-03T01:30:00.000Z");
    expect(eventInstant("2027-02-29T08:00", original.timeZone)).toBeNull();
    expect(eventInstant("", original.timeZone)).toBeNull();
  });

  it("reaproveita só texto, visual e local em um novo rascunho", () => {
    const copy = invitationDraft(original, true, Date.parse("2027-01-01T18:00:00Z"));
    const payload = invitationPayload(copy);
    expect(payload).toMatchObject({
      status: "DRAFT",
      title: "Chalé do Lago (cópia)",
      eventSlug: "chale-do-lago-copia",
      startsAt: "2027-01-31T21:00:00.000Z",
      reminderAt: null,
      retentionUntil: null,
      theme: original.theme,
    });
    expect(payload).not.toHaveProperty("guests");
    expect(payload).not.toHaveProperty("gifts");
    expect(payload).not.toHaveProperty("id");
  });

  it("encaminha prazos incompatíveis à seção certa", () => {
    const draft = invitationDraft(original);
    expect(validateInvitation(draft)).toBeNull();
    expect(validateInvitation({ ...draft, confirmationDeadline: "2028-01-01T19:00" })?.page).toBe("content");
    expect(validateInvitation({ ...draft, reminderAt: draft.startsAt })?.page).toBe("options");
    expect(validateInvitation({ ...draft, retentionUntil: draft.startsAt })?.page).toBe("options");
  });

  it("recusa opções de estilo arbitrárias ou texto além do limite", () => {
    for (const extra of [{ layout: "SCRIPT" }, { signature: "x".repeat(101) }, { url: "https://example.test" }]) {
      expect(presenceEventUpdateSchema.safeParse({ theme: { ...original.theme, ...extra } }).success).toBe(false);
    }
  });
});
