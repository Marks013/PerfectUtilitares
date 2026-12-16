import {
  presenceConfirmationContractSchema,
  type PresenceStateContract,
} from "@/lib/presence/public-contract";

type SavedAttendance = Pick<
  PresenceStateContract["guest"],
  "rsvpStatus" | "adultCount" | "childCount"
>;

type AttendanceRequest = Omit<SavedAttendance, "rsvpStatus"> & {
  status: Exclude<SavedAttendance["rsvpStatus"], "PENDING">;
};

export function readSavedAttendance(payload: unknown, request: AttendanceRequest) {
  const parsed = presenceConfirmationContractSchema.safeParse(payload);
  if (
    !parsed.success ||
    parsed.data.rsvpStatus !== request.status ||
    parsed.data.adultCount !== request.adultCount ||
    parsed.data.childCount !== request.childCount
  ) {
    return null;
  }
  return parsed.data;
}

export function hasInvitationWhatsApp(phone: string | undefined): phone is string {
  return typeof phone === "string" && /^[1-9][0-9]{9,14}$/.test(phone);
}

export function invitationWhatsAppUrl(
  phone: string | undefined,
  saved: SavedAttendance,
) {
  if (!hasInvitationWhatsApp(phone) || saved.rsvpStatus === "PENDING") {
    return null;
  }
  const message = saved.rsvpStatus === "CONFIRMED"
    ? `Olá! Confirmei minha presença pelo convite. Adultos: ${saved.adultCount}. Crianças: ${saved.childCount}.`
    : "Olá! Respondi pelo convite que não vou comparecer.";
  return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
}

export function invitationMapUrl(address: string) {
  const query = address.trim();
  if (!query) return null;
  const url = new URL("https://www.google.com/maps/search/");
  url.searchParams.set("api", "1");
  url.searchParams.set("query", query);
  return url.toString();
}
