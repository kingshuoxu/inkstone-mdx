export const DRAFT_KEY = "inkstone.draft.v1";
export function readDraft(storage) {
  try {
    const d = JSON.parse(storage.getItem(DRAFT_KEY));
    return d && typeof d.source === "string" && typeof d.name === "string"
      ? d
      : null;
  } catch {
    return null;
  }
}
export function writeDraft(storage, source, name) {
  storage.setItem(
    DRAFT_KEY,
    JSON.stringify({ source, name, updated: Date.now() }),
  );
}
export async function fileText(file) {
  return file.arrayBuffer
    ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await file.arrayBuffer(),
      )
    : file.text();
}
async function sameEntry(target, opened) {
  if (!opened) return false;
  if (target === opened) return true;
  let same;
  try {
    same =
      typeof target.isSameEntry === "function"
        ? await target.isSameEntry(opened)
        : await opened.isSameEntry?.(target);
  } catch {
    // A failed comparison cannot establish that this is a different file.
  }
  if (typeof same !== "boolean")
    throw new Error(
      "Could not verify whether the selected file is the open document. Nothing was written.",
    );
  return same;
}
export async function savePickedHandle(target, source, opened, baseline) {
  // A picker can return a new handle for the same file. Keep its old baseline.
  if (!(await sameEntry(target, opened)))
    baseline = await fileText(await target.getFile());
  await saveHandle(target, source, baseline);
}
export async function saveHandle(handle, source, baseline) {
  const current = await handle.getFile();
  if ((await fileText(current)) !== baseline)
    throw new Error(
      "File changed on disk. Use Save a copy to preserve both versions.",
    );
  const writable = await handle.createWritable();
  try {
    await writable.write(source);
    // The browser stages writes until close. Abort if the disk changed meanwhile.
    if ((await fileText(await handle.getFile())) !== baseline)
      throw new Error("File changed during save. Use Save a copy.");
    await writable.close();
  } catch (e) {
    try {
      await writable.abort();
    } catch {}
    throw e;
  }
}
