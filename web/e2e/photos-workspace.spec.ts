import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { loginAsAdmin } from "./admin-session";
import { expect, test } from "./fixtures";

test.use({ hasTouch: true, viewport: { width: 360, height: 700 } });

test("photo workspace selects a portrait and downloads the configured format and batch", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Requires the isolated runtime");
  test.setTimeout(90_000);
  await loginAsAdmin(page);
  const buffer = await sharp({
    create: { width: 32, height: 48, channels: 3, background: "#bca48b" },
  }).png().toBuffer();
  await page.goto("/fotos");
  await expect(page.getByRole("heading", { name: "Fotos 3×4", exact: true })).toBeVisible();
  const downloadPhoto = page.getByRole("button", { name: "Baixar foto atual" });
  await expect(downloadPhoto).toBeDisabled();
  const selectedName = "segunda-foto-com-nome-extenso-para-o-editor-3x4.png";
  await page.getByLabel("Selecionar fotos").setInputFiles(
    ["primeira.png", selectedName].map((name) => ({ name, mimeType: "image/png", buffer })),
  );

  const secondPhoto = page.getByRole("button", { name: selectedName, exact: true });
  await secondPhoto.tap();
  await expect(secondPhoto).toHaveAttribute("aria-pressed", "true");
  const editor = page.getByRole("region", { name: "Enquadramento 3:4" });
  await expect(editor).toContainText(selectedName);
  const editorOverflow = () => editor.evaluate((element) => element.scrollWidth - element.clientWidth);
  await expect.poll(editorOverflow).toBeLessThanOrEqual(1);
  await page.getByLabel("Formato", { exact: true }).selectOption("png");
  await page.getByLabel("Adicionar borda").uncheck();

  const photoDownload = page.waitForEvent("download");
  await downloadPhoto.tap();
  const photo = await photoDownload;
  expect(photo.suggestedFilename()).toMatch(/^segunda.*\.png$/i);
  const photoPath = await photo.path();
  expect(photoPath).toBeTruthy();
  expect(await sharp(photoPath!).metadata()).toMatchObject({ format: "png", width: 354, height: 472 });

  const zipDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Baixar ZIP", exact: true }).tap();
  const zip = await zipDownload;
  expect(zip.suggestedFilename()).toMatch(/\.zip$/i);
  expect((await readFile((await zip.path())!)).subarray(0, 4)).toEqual(Buffer.from("504b0304", "hex"));
  await expect.poll(editorOverflow).toBeLessThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});
