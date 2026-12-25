import { test, expect, _electron as electron } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const hash = (s) => createHash("sha256").update(s).digest("hex");
async function launch() {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "ink-extended-"));
  const args = process.env.INKSTONE_EXECUTABLE ? [] : [path.resolve(".")];
  args.push("--user-data-dir=" + profile);
  if (process.env.INKSTONE_SYSTEM_IME === "1")
    args.push("--ozone-platform=x11", "--gtk-version=3");
  if (process.platform === "linux") args.push("--no-sandbox");
  const app = await electron.launch({
    executablePath: process.env.INKSTONE_EXECUTABLE || undefined,
    args,
  });
  const page = await app.firstWindow();
  await app.evaluate(({ dialog, BrowserWindow }) => {
    dialog.showMessageBoxSync = () => 1;
    const w = BrowserWindow.getAllWindows()[0];
    w.show();
    w.focus();
  });
  return { app, page, profile };
}
async function close(app, profile) {
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().forEach((w) => w.destroy()),
  );
  await app.close();
  await fs.rm(profile, { recursive: true, force: true });
}
async function draftDigest(page) {
  return page.evaluate(async () => {
    const { name, source } = JSON.parse(
      localStorage.getItem("inkstone.draft.v1"),
    );
    const bytes = new TextEncoder().encode(source);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return {
      name,
      bytes: bytes.length,
      sha256: Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join(""),
    };
  });
}
test("near-5-MiB native edit save copy and reload", async () => {
  test.setTimeout(120000);
  const { app, page, profile } = await launch();
  page.on("pageerror", (error) => console.error("PAGE_ERROR", error.message));
  page.on("console", (message) => {
    if (message.type() === "error")
      console.error("RENDERER_ERROR", message.text());
  });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink-large-"));
  const file = path.join(dir, "large.mdx"),
    copy = path.join(dir, "copy.mdx");
  try {
    const unit = "# 中文大文件\n\n**保存与恢复**。\n\n";
    const source = unit.repeat(
      Math.floor((5 * 1024 * 1024 - 4096) / Buffer.byteLength(unit)),
    );
    await fs.writeFile(file, source);
    await app.evaluate(
      ({ dialog }, { file, copy }) => {
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [file],
        });
        dialog.showSaveDialog = async () => ({
          canceled: false,
          filePath: copy,
        });
      },
      { file, copy },
    );
    await page.locator("#open").click();
    await expect(page.locator("#file-name")).toHaveText("large.mdx");
    await expect(page.locator("iframe")).toHaveCount(0);
    await expect(page.locator(".cm-editor")).toHaveAttribute(
      "data-highlight-state",
      "ready",
      { timeout: 30000 },
    );
    await expect(
      page.locator('.cm-content span[class*="ink-token-"]').first(),
    ).toBeVisible();
    await page.locator(".cm-content").focus();
    await expect(page.locator(".cm-content")).toBeFocused();
    await page.keyboard.press("ControlOrMeta+End");
    for (let i = 0; i < 20; i++) await page.keyboard.insertText("中");
    const expected = source + "中".repeat(20);
    const bytes = Buffer.byteLength(expected);
    const sha256 = hash(expected);
    await expect(page.locator("#dirty-dot")).toHaveCSS("visibility", "visible");
    await expect(page.locator("#draft-status")).toHaveText(
      "Recovery draft saved locally",
    );
    const content = { bytes, sha256 };
    expect(await draftDigest(page)).toEqual({ name: "large.mdx", ...content });
    await expect(page.locator(".cm-editor")).toHaveAttribute(
      "data-highlight-state",
      "ready",
      { timeout: 30000 },
    );
    for (const [button, target] of [
      ["#save", file],
      ["#copy", copy],
    ]) {
      await page.locator(button).click();
      // Wait for the IPC result before opening the target. Polling the file
      // during replacement can interfere with the Windows rename.
      await expect(page.locator("#save")).toBeEnabled();
      const notice = await page.locator("#notice").textContent();
      expect(notice).toBe("Saved to disk.");
      const name = path.basename(target);
      await expect(page.locator("#file-name")).toHaveText(name);
      expect(hash(await fs.readFile(target)), target).toBe(sha256);
    }
    await page.reload();
    await expect(page.locator("#notice")).toContainText("Recovered your last");
    await expect(page.locator("#file-name")).toHaveText("copy.mdx");
    expect(await draftDigest(page)).toEqual({ name: "copy.mdx", ...content });
    await expect(page.locator("iframe")).toHaveCount(0);
    console.log(
      "NATIVE_LARGE_FILE",
      JSON.stringify({
        platform: process.platform,
        bytes,
        sha256,
        packaged: !!process.env.INKSTONE_EXECUTABLE,
      }),
    );
  } catch (error) {
    const state = await page
      .evaluate(() => ({
        file: document.querySelector("#file-name")?.textContent,
        notice: document.querySelector("#notice")?.textContent,
        draft: document.querySelector("#draft-status")?.textContent,
        saving: document.querySelector("#save")?.disabled,
        focused: document.activeElement?.className,
      }))
      .catch((e) => e.message);
    console.error("NATIVE_LARGE_FILE_FAILURE", process.platform, state);
    throw error;
  } finally {
    await close(app, profile);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test("real Linux IBus libpinyin system IME via X11 keys", async () => {
  test.skip(
    process.env.INKSTONE_SYSTEM_IME !== "1",
    "Requires a real IBus/X11 session; not replaced with simulated text.",
  );
  const { app, page, profile } = await launch();
  try {
    await page.locator("#pause").click();
    await page.locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    expect(execFileSync("ibus", ["engine"], { encoding: "utf8" }).trim()).toBe(
      "libpinyin",
    );
    execFileSync("xdotool", [
      "type",
      "--clearmodifiers",
      "--delay",
      "120",
      "nihao",
    ]);
    execFileSync("xdotool", ["key", "space"]);
    await expect
      .poll(
        () =>
          page.evaluate(
            () => JSON.parse(localStorage.getItem("inkstone.draft.v1")).source,
          ),
        { timeout: 15000 },
      )
      .toBe("你好");
    await page.screenshot({ path: "docs/desktop-system-ime.png" });
    console.log(
      "SYSTEM_IME",
      JSON.stringify({
        platform: "Linux",
        engine: "IBus libpinyin",
        input: "X11-injected key events nihao + space",
        result: "你好",
        humanManual: false,
      }),
    );
  } finally {
    await close(app, profile);
  }
});
