import { test, expect, _electron as electron } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Permit reading/writing, but deny FILE_SHARE_DELETE until the application
// has written a temporary file. This exercises an actual Windows rename error.
const holdFile = `
$ErrorActionPreference = 'Stop'
$stream = [IO.File]::Open($env:INK_LOCK_FILE, 'Open', 'Read', 'ReadWrite')
try {
  [Console]::WriteLine('locked')
  $dir = [IO.Path]::GetDirectoryName($env:INK_LOCK_FILE)
  $timer = [Diagnostics.Stopwatch]::StartNew()
  while ([IO.Directory]::GetFiles($dir, '.inkstone-*.tmp').Length -eq 0) {
    if ($timer.ElapsedMilliseconds -gt 10000) { throw 'No save attempt' }
    Start-Sleep -Milliseconds 10
  }
  Start-Sleep -Milliseconds 200
} finally {
  $stream.Dispose()
}
`;

test("Windows saves across a transient sharing violation and detects a case alias", async () => {
  test.skip(
    process.platform !== "win32",
    "Requires Windows file sharing modes",
  );
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ink-busy-"));
  const file = path.join(dir, "doc.mdx");
  const alias = path.join(dir, "DOC.mdx");
  const args = process.env.INKSTONE_EXECUTABLE ? [] : [path.resolve(".")];
  args.push("--user-data-dir=" + path.join(dir, "profile"), "--lang=en-US");
  let app, holder;
  try {
    await fs.writeFile(file, "# Original");
    app = await electron.launch({
      args,
      executablePath: process.env.INKSTONE_EXECUTABLE || undefined,
    });
    await app.evaluate(
      ({ dialog }, { file, alias }) => {
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [file],
        });
        dialog.showSaveDialog = async () => ({
          canceled: false,
          filePath: alias,
        });
        dialog.showMessageBoxSync = () => 1;
      },
      { file, alias },
    );
    const page = await app.firstWindow();
    await page.locator("#open").click();
    const editor = page.locator(".cm-content");
    await expect(editor).toContainText("Original");
    await editor.click();
    await page.keyboard.press("Control+a");
    await page.keyboard.insertText("# Local");
    await expect(editor).toContainText("Local");
    holder = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", holdFile],
      {
        env: { ...process.env, INK_LOCK_FILE: file },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const finished = once(holder, "exit");
    const ready = await Promise.race([once(holder.stdout, "data"), finished]);
    expect(String(ready[0]).trim()).toBe("locked");
    await page.locator("#save").click();
    await expect(page.locator("#notice")).toHaveText("Saved to disk.");
    expect((await finished)[0]).toBe(0);
    expect(await fs.readFile(file, "utf8")).toBe("# Local");
    await fs.writeFile(file, "# External");
    expect(await fs.readFile(alias, "utf8")).toBe("# External");
    await page.locator("#copy").click();
    await expect(page.locator("#notice")).toContainText("changed on disk");
    expect(await fs.readFile(file, "utf8")).toBe("# External");
    await expect(editor).toContainText("Local");
    await fs.unlink(file);
    await page.locator("#copy").click();
    await expect(page.locator("#save")).toBeEnabled();
    await expect(page.locator("#notice")).toContainText("changed on disk");
    await expect(fs.stat(alias)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (holder && holder.exitCode === null) holder.kill();
    await app?.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
