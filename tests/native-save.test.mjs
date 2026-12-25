import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  atomicSave,
  readDocument,
  resolveSaveTarget,
} from "../desktop/files.mjs";

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "inkstone-save-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "doc.mdx");
  await fs.writeFile(file, "initial");
  return { dir, file };
}

const busy = (code) => Object.assign(new Error(code), { code });

test("Windows retries temporary sharing errors without rewriting the temporary file", async (t) => {
  const { dir, file } = await fixture(t);
  const rename = fs.rename;
  const failures = ["EPERM", "EACCES", "EBUSY"];
  const targets = new Set();
  const replace = t.mock.method(fs, "rename", async (tmp, dest) => {
    targets.add(tmp);
    assert.equal(await fs.readFile(file, "utf8"), "initial");
    if (failures.length) throw busy(failures.shift());
    return rename(tmp, dest);
  });
  await atomicSave(file, "saved", "initial", "win32");
  assert.equal(replace.mock.callCount(), 4);
  assert.equal(targets.size, 1);
  assert.equal(await fs.readFile(file, "utf8"), "saved");
  assert.deepEqual(await fs.readdir(dir), ["doc.mdx"]);
});

test("an external edit while Windows is busy stops replacement, even for equal byte lengths", async (t) => {
  const { dir, file } = await fixture(t);
  const replace = t.mock.method(fs, "rename", async () => {
    await fs.writeFile(file, "changed");
    throw busy("EBUSY");
  });
  await assert.rejects(
    atomicSave(file, "lost", "initial", "win32"),
    /changed during save/,
  );
  assert.equal(replace.mock.callCount(), 1);
  assert.equal(await fs.readFile(file, "utf8"), "changed");
  assert.deepEqual(await fs.readdir(dir), ["doc.mdx"]);
});

for (const links of [true, false]) {
  test(`a competing creator wins without being overwritten (hard links: ${links})`, async (t) => {
    const { dir } = await fixture(t);
    const copy = path.join(dir, "copy.mdx");
    const link = fs.link;
    t.mock.method(fs, "link", async (tmp, file) => {
      await fs.writeFile(copy, "someone else");
      if (!links) throw busy("ENOTSUP");
      return link(tmp, file);
    });
    await assert.rejects(
      atomicSave(copy, "draft", null, "win32"),
      /changed during save/,
    );
    assert.equal(await fs.readFile(copy, "utf8"), "someone else");
    assert.deepEqual((await fs.readdir(dir)).sort(), ["copy.mdx", "doc.mdx"]);
  });
}

test("a new file can be saved on volumes without hard links", async (t) => {
  const { dir } = await fixture(t);
  const copy = path.join(dir, "copy.mdx");
  t.mock.method(fs, "link", async () => {
    throw busy("ENOTSUP");
  });
  await atomicSave(copy, "draft", null);
  assert.equal(await fs.readFile(copy, "utf8"), "draft");
});

for (const [platform, code, attempts] of [
  ["linux", "EPERM", 1],
  ["win32", "ENOSPC", 1],
  ["win32", "EPERM", 7],
]) {
  test(`${platform} ${code} leaves the file intact after ${attempts} attempt(s)`, async (t) => {
    const { dir, file } = await fixture(t);
    const replace = t.mock.method(fs, "rename", async () => {
      throw busy(code);
    });
    await assert.rejects(atomicSave(file, "lost", "initial", platform), {
      code,
    });
    assert.equal(replace.mock.callCount(), attempts);
    assert.equal(await fs.readFile(file, "utf8"), "initial");
    assert.deepEqual(await fs.readdir(dir), ["doc.mdx"]);
  });
}

test("aliases keep the original baseline and a deleted original is not recreated", async (t) => {
  const { dir, file } = await fixture(t);
  const opened = await readDocument(file);
  const alias = path.join(dir, "alias.mdx");
  await fs.link(file, alias);
  await fs.writeFile(file, "changed");
  const { target, baseline } = await resolveSaveTarget(alias, opened);
  await assert.rejects(
    atomicSave(target, "draft", baseline),
    /changed on disk/,
  );
  assert.equal(await fs.readFile(alias, "utf8"), "changed");
  await fs.unlink(file);
  const deleted = await resolveSaveTarget(file, opened);
  await assert.rejects(
    atomicSave(deleted.target, "draft", deleted.baseline),
    /changed on disk/,
  );
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
});

test("copying over a different document checks its own baseline", async (t) => {
  const { dir, file } = await fixture(t);
  const opened = await readDocument(file);
  const copy = path.join(dir, "copy.mdx");
  await fs.writeFile(copy, "old");
  const { target, baseline } = await resolveSaveTarget(copy, opened);
  assert.equal(baseline, "old");
  await fs.writeFile(copy, "new");
  await assert.rejects(
    atomicSave(target, "draft", baseline),
    /changed on disk/,
  );
  assert.equal(await fs.readFile(file, "utf8"), "initial");
  assert.equal(await fs.readFile(copy, "utf8"), "new");
});

test(
  "a symlink substituted between attempts is rejected even with identical text",
  { skip: process.platform === "win32" },
  async (t) => {
    const { dir, file } = await fixture(t);
    const other = path.join(dir, "other.mdx");
    await fs.writeFile(other, "initial");
    const rename = t.mock.method(fs, "rename", async () => {
      await fs.unlink(file);
      await fs.symlink(other, file);
      throw busy("EPERM");
    });
    await assert.rejects(
      atomicSave(file, "draft", "initial", "win32"),
      /symbolic link/,
    );
    assert.equal(rename.mock.callCount(), 1);
    assert.equal((await fs.lstat(file)).isSymbolicLink(), true);
    assert.equal(await fs.readFile(other, "utf8"), "initial");
  },
);
