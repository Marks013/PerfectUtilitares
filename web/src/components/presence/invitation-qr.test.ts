import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { invitationQrGraphic, invitationQrMatrix } from "./invitation-qr";

const invite = "https://convite.exemplo/p/p_N9t51ZXQwhA3Omv-";

describe("invitation QR", () => {
  // Reference matrix digests from ReportLab QRCode with QR8bitByte and error correction M.
  // Hash the rows without a margin, mapping light and dark modules to ASCII 0 and 1.
  it.each([
    ["https://x/".padEnd(14, "a"), 21, "a72cfc774f6bbcc1170b7fa9171386d253bc025c014843c27ff1850888ef893b"],
    ["https://x/".padEnd(26, "a"), 25, "4b9a5263a6a37c62e04c8606c23a683d0a2af1ddf6e1d4d7f43e4b3e832431fb"],
    ["https://x/".padEnd(42, "a"), 29, "ea2c3bdfa4c2f8253dbe937aa7b16239317e9e7553f95527c9b872cf14f9713b"],
    [invite, 33, "44fe7e637cbadbc40f57e19417b5a80d7f2da60c39fb17b6407ca257bfb9e6b8"],
    ["https://x/".padEnd(84, "a"), 37, "205a8478292c75649e975229d896126b3561e0324a104401464ae27ae63c071f"],
    ["https://x/".padEnd(106, "a"), 41, "e20865e2f0b60b31b3aef6c151117e1cd408b7ce2cb2c52ca15a6c36347aaac9"],
  ])("matches the reference matrix for %s", (link, size, digest) => {
    const matrix = invitationQrMatrix(link);
    expect(matrix).toHaveLength(size);
    const modules = matrix?.flat().map(Number).join("") ?? "";
    expect(createHash("sha256").update(modules).digest("hex")).toBe(digest);
  });

  it("exports the same modules as the preview and adds a four-module white margin", () => {
    const graphic = invitationQrGraphic(invite);
    expect(graphic?.size).toBe(41);
    expect(graphic?.path).toMatch(/^M4 4h1v1h-1z/);
    expect(graphic?.path).not.toMatch(/M(?:[0-3] |\d+ [0-3]h)/);
    const source = decodeURIComponent(graphic?.downloadUrl.split(",")[1] ?? "");
    expect(source).toContain('viewBox="0 0 41 41" width="656" height="656"');
    expect(source).toContain('<rect width="41" height="41" fill="#fff"/>');
    expect(source).toContain(`<path fill="#000" d="${graphic?.path}"/>`);
    expect(source).not.toContain(invite);
  });

  it.each(["", "é", invite + "\n", "https://x/".padEnd(107, "a")])(
    "fails without changing an unsupported payload",
    (link) => {
      expect(invitationQrMatrix(link)).toBeNull();
      expect(invitationQrGraphic(link)).toBeNull();
    },
  );
});
