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
  })
    .png()
    .toBuffer();
  await page.goto("/fotos");
  await expect(page.getByRole("heading", { name: "Fotos 3×4", exact: true })).toBeVisible();
  const downloadPhoto = page.getByRole("button", { name: "Baixar foto atual" });
  await expect(downloadPhoto).toBeDisabled();
  const selectedName = "segunda-foto-com-nome-extenso-para-o-editor-3x4.png";
  await page.getByLabel("Selecionar fotos").setInputFiles(["primeira.png", selectedName].map(name => ({ name, mimeType: "image/png", buffer })));

  const secondPhoto = page.getByRole("button", { name: selectedName, exact: true });
  await secondPhoto.tap();
  await expect(secondPhoto).toHaveAttribute("aria-pressed", "true");
  const editor = page.getByRole("region", { name: "Enquadramento 3:4" });
  await expect(editor).toContainText(selectedName);
  const editorOverflow = () => editor.evaluate(element => element.scrollWidth - element.clientWidth);
  await expect.poll(editorOverflow).toBeLessThanOrEqual(1);
  await page.getByLabel("Formato", { exact: true }).selectOption("png");
  await page.getByLabel("Adicionar borda").uncheck();

  // Selecting a file with a name already in the list replaces it and keeps the selection.
  await page.getByLabel("Selecionar fotos").setInputFiles([{ name: "primeira.png", mimeType: "image/png", buffer }]);
  await expect(page.getByRole("button", { name: "primeira.png", exact: true })).toHaveCount(1);
  await expect(secondPhoto).toHaveAttribute("aria-pressed", "true");

  // Chromium only exposes a multipart body with files for intercepted requests.
  const bodies = new Map<string, string>();
  await page.route("**/api/fotos/**", async route => {
    bodies.set(new URL(route.request().url()).pathname, route.request().postData() ?? "");
    await route.continue();
  });
  const field = (body: string | undefined, name: string) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(body ?? "")?.[1];
  const settings = (body: string | undefined) =>
    Object.fromEntries(
      ["format", "quality", "contrast", "brightness", "addBorder", "borderWidth", "borderColor", "replaceOriginal", "convertToJpg"].map(name => [
        name,
        field(body, name),
      ]),
    );
  const chosen = {
    format: "png",
    quality: expect.any(String),
    contrast: "1",
    brightness: "1",
    addBorder: "false",
    borderWidth: expect.any(String),
    borderColor: expect.any(String),
    replaceOriginal: "true",
    convertToJpg: "false",
  };

  const photoDownload = page.waitForEvent("download");
  await downloadPhoto.tap();
  await expect.poll(() => settings(bodies.get("/api/fotos/processar"))).toEqual(chosen);
  const photo = await photoDownload;
  expect(photo.suggestedFilename()).toMatch(/^segunda.*\.png$/i);
  const photoPath = await photo.path();
  expect(photoPath).toBeTruthy();
  expect(await sharp(photoPath!).metadata()).toMatchObject({ format: "png", width: 354, height: 472 });

  const zipDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Baixar ZIP", exact: true }).tap();
  await expect.poll(() => settings(bodies.get("/api/fotos/lote"))).toEqual(chosen);
  const zip = await zipDownload;
  expect(zip.suggestedFilename()).toMatch(/\.zip$/i);
  expect((await readFile((await zip.path())!)).subarray(0, 4)).toEqual(Buffer.from("504b0304", "hex"));
  await expect.poll(editorOverflow).toBeLessThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});
