import { test, expect, _electron as electron } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

for (const insideProject of [true, false]) {
  const folder = insideProject ? "containing" : "different";
  for (const change of ["unchanged", "edited", "deleted"]) {
    const suffix =
      change === "unchanged" ? "" : ` (file ${change} before trust)`;
    test(`opening a ${folder} project keeps the file's save binding${suffix}`, async () => {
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
            globalThis.copyDialogs = 0;
            dialog.showSaveDialog = async () => {
              globalThis.copyDialogs++;
              const filePath = globalThis.copyTarget;
              return filePath
                ? { canceled: false, filePath }
                : { canceled: true };
            };
          },
          { file, project },
        );
        const page = await app.firstWindow();
        await page.evaluate(() => {
          // Trust has its own native prompt. Reject any request to replace the draft.
          window.confirm = () => false;
        });
        await page.locator("#open").click();
        const editor = page.locator(".cm-content");
        await expect(editor).toContainText("On disk");
        const notice = page.locator("#notice");
        const filename = page.locator("#file-name");
        let dialogs = 0;
        async function save(button, target = null) {
          if (button === "#copy") dialogs++;
          await app.evaluate((_, target) => {
            globalThis.copyTarget = target;
          }, target);
          await page.locator(button).click();
          await expect(page.locator("#save")).toBeEnabled();
          expect(await app.evaluate(() => globalThis.copyDialogs)).toBe(
            dialogs,
          );
        }
        async function edit(text) {
          await editor.click();
          await page.keyboard.press("ControlOrMeta+a");
          await page.keyboard.insertText(text);
          await expect(editor).toContainText(text);
        }
        async function expectOriginalPreserved() {
          if (change === "deleted")
            await expect(fs.stat(file)).rejects.toMatchObject({
              code: "ENOENT",
            });
          else expect(await fs.readFile(file, "utf8")).toBe("# External edit");
        }
        await edit("# Local draft");
        if (change === "edited") await fs.writeFile(file, "# External edit");
        if (change === "deleted") await fs.unlink(file);

        await page.locator("#project-open").click();
        await expect(page.locator("#project-status")).toContainText(
          "Trusted this session",
        );
        await expect(editor).toContainText("Local draft");
        if (!insideProject && change === "unchanged") {
          const error = await page.evaluate(async () => {
            try {
              await window.inkstoneDesktop.compile("# Not in this project");
            } catch (e) {
              return e.message;
            }
          });
          expect(error).toContain("escapes the trusted workspace");
        }
        if (change === "unchanged") {
          await save("#save");
          await expect(notice).toHaveText("Saved to disk.");
          expect(await fs.readFile(file, "utf8")).toBe("# Local draft");
          await fs.writeFile(file, "# External edit");
        }

        // When the file changed before trust, try Save a copy first. An
        // intervening successful Save would have replaced the opening baseline.
        const attempts =
          change === "unchanged" ? ["#save", "#copy"] : ["#copy", "#save"];
        for (const button of attempts) {
          await save(button, button === "#copy" ? file : null);
          await expect(notice).toContainText("changed on disk");
          await expect(filename).toHaveText("index.mdx");
          await expect(editor).toContainText("Local draft");
          await expectOriginalPreserved();
        }

        await save("#copy", copy);
        await expect(notice).toHaveText("Saved to disk.");
        await expect(filename).toHaveText("copy.mdx");
        expect(await fs.readFile(copy, "utf8")).toBe("# Local draft");
        await expectOriginalPreserved();

        await edit("# Edited copy");
        await save("#copy"); // Cancel, leaving the new binding and dirty draft intact.
        await expect(filename).toHaveText("copy.mdx");
        await expect(editor).toContainText("Edited copy");
        await expect(page.locator("#dirty-dot")).toHaveCSS(
          "visibility",
          "visible",
        );
        expect(await fs.readFile(copy, "utf8")).toBe("# Local draft");
        await save("#save");
        await expect(notice).toHaveText("Saved to disk.");
        expect(await fs.readFile(copy, "utf8")).toBe("# Edited copy");
        await expectOriginalPreserved();
      } finally {
        await app?.close();
        await fs.rm(fixture, { recursive: true, force: true });
      }
    });
  }
}
