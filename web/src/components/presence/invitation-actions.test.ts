import { describe, expect, it } from "vitest";
import {
  hasInvitationWhatsApp,
  invitationMapUrl,
  invitationWhatsAppUrl,
  readSavedAttendance,
} from "./invitation-actions-model";

const phone = "5511999999999";
const confirmation = {
  revision: 4,
  rsvpStatus: "CONFIRMED",
  adultCount: 2,
  childCount: 1,
} as const;
const request = { status: "CONFIRMED", adultCount: 2, childCount: 1 } as const;

describe("invitation WhatsApp actions", () => {
  it.each([undefined, "", "+5511999999999", "0551199999999", "5511/other", "123456789", "1234567890123456"])(
    "rejects an invalid WhatsApp number (%s)",
    (value) => {
      expect(hasInvitationWhatsApp(value)).toBe(false);
      expect(invitationWhatsAppUrl(value, confirmation)).toBeNull();
    },
  );

  it.each(["1234567890", phone, "123456789012345"])("accepts %s", (value) => {
    expect(hasInvitationWhatsApp(value)).toBe(true);
  });

  it("uses counts from the accepted confirmation and excludes private invitation data", () => {
    const saved = readSavedAttendance(
      { ...confirmation, name: "Private name", token: "private-token" },
      request,
    );
    expect(saved).toEqual(confirmation);
    if (!saved) return;
    const result = invitationWhatsAppUrl(phone, saved);
    const url = new URL(result ?? "");
    expect(url.origin).toBe("https://wa.me");
    expect(url.pathname).toBe(`/${phone}`);
    expect([...url.searchParams.keys()]).toEqual(["text"]);
    expect(url.searchParams.get("text")).toBe(
      "Olá! Confirmei minha presença pelo convite. Adultos: 2. Crianças: 1.",
    );
  });

  it("rejects malformed responses or responses with different attendance", () => {
    expect(readSavedAttendance(null, request)).toBeNull();
    expect(readSavedAttendance({ ...confirmation, adultCount: 1 }, request)).toBeNull();
    expect(readSavedAttendance({ ...confirmation, childCount: 0 }, request)).toBeNull();
    expect(readSavedAttendance({ ...confirmation, rsvpStatus: "DECLINED" }, request)).toBeNull();
    expect(readSavedAttendance({ ...confirmation, revision: "4" }, request)).toBeNull();
  });

  it("works with a saved refusal and never shares a pending response", () => {
    const declined = { ...confirmation, rsvpStatus: "DECLINED", adultCount: 0, childCount: 0 } as const;
    expect(readSavedAttendance(declined, { status: "DECLINED", adultCount: 0, childCount: 0 })).toEqual(declined);
    const url = new URL(invitationWhatsAppUrl(phone, declined) ?? "");
    expect(url.searchParams.get("text")).toBe("Olá! Respondi pelo convite que não vou comparecer.");
    expect(invitationWhatsAppUrl(phone, { ...declined, rsvpStatus: "PENDING" })).toBeNull();
  });
});

describe("invitation map action", () => {
  it("encodes only the address as a Google Maps search parameter", () => {
    const address = "Praça São João, 20 &query=ignored #sala";
    const url = new URL(invitationMapUrl(`  ${address}  `) ?? "");
    expect(url.origin).toBe("https://www.google.com");
    expect(url.pathname).toBe("/maps/search/");
    expect([...url.searchParams]).toEqual([["api", "1"], ["query", address]]);
    expect(url.hash).toBe("");
  });

  it("omits the map link for an empty address", () => {
    expect(invitationMapUrl("   ")).toBeNull();
  });
});
