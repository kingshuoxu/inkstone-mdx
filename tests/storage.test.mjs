import test from "node:test";
import assert from "node:assert/strict";
import { saveHandle, savePickedHandle } from "../src/storage.js";

function fileHandle(...versions) {
  return {
    name: "index.mdx",
    writes: [],
    async getFile() {
      const text = versions.length > 1 ? versions.shift() : versions[0];
      return new Blob([text]);
    },
    async createWritable() {
      const writes = this.writes;
      writes.push("opened");
      return {
        write: async (text) => writes.push(text),
        close: async () => writes.push("closed"),
        abort: async () => writes.push("aborted"),
      };
    },
  };
}

test("reselecting the same handle or entry keeps the original baseline", async () => {
  const target = fileHandle("external");
  const alias = { isSameEntry: async (other) => other === target };
  for (const opened of [target, alias]) {
    await assert.rejects(
      savePickedHandle(target, "draft", opened, "original"),
      /changed on disk/,
    );
    assert.deepEqual(target.writes, []);
  }
  await savePickedHandle(target, "draft", target, "external");
  assert.deepEqual(target.writes, ["opened", "draft", "closed"]);
});

test("an unavailable, failed or inconclusive identity check never opens a writer", async () => {
  const target = fileHandle("external");
  for (const compare of [
    undefined,
    async () => {
      throw new DOMException("comparison failed", "AbortError");
    },
    async () => null,
  ]) {
    target.isSameEntry = compare;
    await assert.rejects(
      savePickedHandle(target, "draft", fileHandle("original"), "original"),
      /Could not verify/,
    );
    assert.deepEqual(target.writes, []);
  }
});

test("first saves and distinct destinations use the selected file's baseline", async () => {
  const opened = fileHandle("original");
  for (const current of [null, opened]) {
    const target = fileHandle("existing copy");
    if (current) target.isSameEntry = async () => false;
    await savePickedHandle(target, "draft", current, "original");
    assert.deepEqual(target.writes, ["opened", "draft", "closed"]);
  }
  const raced = fileHandle("existing copy", "new external edit");
  raced.isSameEntry = async () => false;
  await assert.rejects(
    savePickedHandle(raced, "draft", opened, "original"),
    /changed on disk/,
  );
  assert.deepEqual(raced.writes, []);
});

test("an edit during a staged write aborts the stream before close", async () => {
  const target = fileHandle("original", "external edit");
  await assert.rejects(
    saveHandle(target, "draft", "original"),
    /changed during save/,
  );
  assert.deepEqual(target.writes, ["opened", "draft", "aborted"]);
  assert.equal(await (await target.getFile()).text(), "external edit");
});
