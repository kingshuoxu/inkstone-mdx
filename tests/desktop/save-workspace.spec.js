import { test, expect, _electron as electron } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

for (const insideProject of [true, false]) {
  test(`opening a ${insideProject ? "containing" : "different"} project keeps the file's save binding`, async () => {
    const fixture = await fs.mkdtemp(
      path.join(os.tmpdir(), "ink-save-project-"),
    );
    const project = path.join(fixture, "project");
    const file = path.join(insideProject ? project : fixture, "index.mdx");
    const copy = path.join(fixture, "copy.mdx");
    const userData = path.join(fixture, "profile");
    await fs.mkdir(project);
    await fs.writeFile(file, "# On disk");
    const args = process.env.INKSTONE_EXECUTABLE ? [] : [path.resolve(".")];
    args.push("--user-data-dir=" + userData, "--lang=en-US");
    if (process.platform === "linux") args.push("--no-sandbox");
    let app;
    try {
      app = await electron.launch({
        executablePath: process.env.INKSTONE_EXECUTABLE || undefined,
        args,
      });
      await app.evaluate(
        ({ dialog }, { file, project }) => {
          dialog.showOpenDialog = async (_win, opts) => ({
            canceled: false,
            filePaths: [
              opts.properties.includes("openDirectory") ? project : file,
            ],
          });
          dialog.showMessageBox = async () => ({ response: 1 });
          dialog.showMessageBoxSync = () => 1;
          dialog.showSaveDialog = async () => ({ canceled: true });
        },
        { file, project },
      );
      const page = await app.firstWindow();
      await page.evaluate(() => {
        window.confirm = () => true;
      });
      await page.locator("#open").click();
      const editor = page.locator(".cm-content");
      await expect(editor).toContainText("On disk");
      await editor.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText("# Local draft");

      await page.locator("#project-open").click();
      await expect(page.locator("#project-status")).toContainText(
        "Trusted this session",
      );
      await expect(editor).toContainText("Local draft");
      if (!insideProject) {
        const error = await page.evaluate(async () => {
          try {
            await window.inkstoneDesktop.compile("# Not in this project");
          } catch (e) {
            return e.message;
          }
        });
        expect(error).toContain("escapes the trusted workspace");
      }
      await page.locator("#save").click();
      await expect.poll(() => fs.readFile(file, "utf8")).toBe("# Local draft");

      await fs.writeFile(file, "# External edit");
      await page.locator("#save").click();
      await expect(page.locator("#notice")).toContainText("changed on disk");
      expect(await fs.readFile(file, "utf8")).toBe("# External edit");
      await expect(editor).toContainText("Local draft");

      await app.evaluate(({ dialog }, file) => {
        dialog.showSaveDialog = async () => ({
          canceled: false,
          filePath: file,
        });
      }, file);
      await page.locator("#copy").click();
      await expect(page.locator("#save")).toBeEnabled();
      await expect(page.locator("#notice")).toContainText("changed on disk");
      expect(await fs.readFile(file, "utf8")).toBe("# External edit");

      await app.evaluate(({ dialog }, copy) => {
        dialog.showSaveDialog = async () => ({
          canceled: false,
          filePath: copy,
        });
      }, copy);
      await page.locator("#copy").click();
      await expect(page.locator("#notice")).toContainText("Saved to disk");
      expect(await fs.readFile(copy, "utf8")).toBe("# Local draft");
      expect(await fs.readFile(file, "utf8")).toBe("# External edit");
    } finally {
      await app?.close();
      await fs.rm(fixture, { recursive: true, force: true });
    }
  });
}
