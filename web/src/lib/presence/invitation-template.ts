import { z } from "zod";
import { presenceThemeSchema, type PresenceTheme } from "./schema";
import { cuidV1 } from "@/lib/cuid-v1";

const templateContent = z
  .object({
    description: z.string().trim().max(2000),
    venueName: z.string().trim().max(160),
    venueAddress: z.string().trim().max(300),
  })
  .strict();

export const templateWrite = z
  .object({
    name: z.string().trim().min(2).max(60),
    theme: presenceThemeSchema,
    content: templateContent.nullable(),
  })
  .strict();

export const templateIdentity = z.object({ id: cuidV1(), updatedAt: z.iso.datetime() }).strict();
export const templateUpdate = templateWrite.extend(templateIdentity.shape);
export type InvitationTemplate = z.infer<typeof templateUpdate>;

export function visualTheme(theme: PresenceTheme): PresenceTheme {
  const { preset, accent, cover, coverPhotoId, focusX, focusY, zoom, typography, layout, alignment } = theme;
  return { preset, accent, cover, coverPhotoId, focusX, focusY, zoom, typography, layout, alignment, welcomeTitle: null };
}

type TemplateFields = z.infer<typeof templateContent> & { theme: PresenceTheme };

export function templateData(draft: TemplateFields, name: string, withContent: boolean) {
  const { theme, description, venueName, venueAddress } = draft;
  return {
    name: name.trim(),
    theme: withContent ? theme : visualTheme(theme),
    content: withContent ? { description, venueName, venueAddress } : null,
  };
}

export function applyTemplate(current: PresenceTheme, template: InvitationTemplate): Partial<TemplateFields> {
  if (template.content) return { ...template.content, theme: template.theme };
  return { theme: { ...current, ...visualTheme(template.theme), welcomeTitle: current.welcomeTitle } };
}
