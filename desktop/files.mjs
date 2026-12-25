import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
export function checkedSource(source) {
  if (typeof source !== "string" || Buffer.byteLength(source) > 5 * 1024 * 1024)
    throw Error("Invalid source or document exceeds 5 MiB.");
  return source;
}
export function isInside(root, file) {
  const rel = path.relative(root, file);
  return (
    rel === "" ||
    (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel))
  );
}
export async function checkedPath(root, file) {
  const real = await fs.realpath(file);
  if (!isInside(root, real))
    throw Error("Import escapes the trusted workspace (including symlinks).");
  return real;
}
export async function readDocument(file) {
  const real = await fs.realpath(file);
  const stat = await fs.stat(real);
  if (!stat.isFile() || stat.size > 5 * 1024 * 1024)
    throw Error("Choose a text file smaller than 5 MiB.");
  const bytes = await fs.readFile(real);
  if (bytes.length > 5 * 1024 * 1024)
    throw Error("Choose a text file smaller than 5 MiB.");
  let source;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw Error("File is not valid UTF-8. Source was not replaced.");
  }
  return {
    path: real,
    name: path.basename(real),
    source,
  };
}

async function entryStat(file) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

async function targetStat(file) {
  const stat = await entryStat(file);
  if (stat?.isSymbolicLink())
    throw Error("Save target became a symbolic link. Choose Save a copy.");
  if (stat && !stat.isFile())
    throw Error("Choose a text file smaller than 5 MiB.");
  return stat;
}

export async function resolveSaveTarget(selected, opened) {
  // Resolve the parent once. Never follow a symlink in the final component.
  const target = path.join(
    await fs.realpath(path.dirname(selected)),
    path.basename(selected),
  );
  const stat = await targetStat(target);
  const same = { target, baseline: opened?.source };
  // A deleted open document must still conflict, even if it no longer resolves.
  // Windows path.relative also treats a case-only change as the same path.
  if (opened && path.relative(opened.path, target) === "") return same;
  if (!stat) return { target, baseline: null };
  if (opened) {
    // Different spellings on a case-insensitive volume, or hard links.
    const original = await entryStat(opened.path);
    if (original && original.dev === stat.dev && original.ino === stat.ino)
      return same;
  }
  return { target, baseline: (await readDocument(target)).source };
}

// Windows sharing violations can briefly block a read or a replace. Bound
// the wait and never remove the original as a fallback for a failed rename.
async function retryBusy(platform, operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (
        platform !== "win32" ||
        attempt >= 6 ||
        !["EBUSY", "EPERM", "EACCES"].includes(error.code)
      )
        throw error;
      await delay(20 * 2 ** attempt);
    }
  }
}

async function checkBaseline(file, baseline, message) {
  const stat = await targetStat(file);
  if (stat === null && baseline === null) return 0o600;
  if (
    !stat ||
    baseline === null ||
    stat.size !== BigInt(baseline.length) ||
    !(await fs.readFile(file)).equals(baseline)
  )
    throw Error(message);
  return Number(stat.mode);
}

async function publishNewFile(tmp, file) {
  // A competing creator can win even after the final check. Never overwrite
  // its entry. On volumes without hard links, copy with exclusive creation.
  try {
    await fs.link(tmp, file);
  } catch (error) {
    if (
      !["EOPNOTSUPP", "ENOTSUP", "ENOSYS", "EPERM", "EINVAL"].includes(
        error.code,
      )
    )
      throw error;
    await fs.copyFile(tmp, file, fs.constants.COPYFILE_EXCL);
  }
}

export async function atomicSave(
  file,
  source,
  baseline,
  platform = process.platform,
) {
  const expected = baseline === null ? null : Buffer.from(baseline, "utf8");
  const mode = await retryBusy(platform, () =>
    checkBaseline(
      file,
      expected,
      "File changed on disk. Use Save a copy to preserve both versions.",
    ),
  );
  const tmp = path.join(path.dirname(file), `.inkstone-${randomUUID()}.tmp`);
  let stream;
  try {
    stream = await fs.open(tmp, "wx", mode);
    await stream.writeFile(source, "utf8");
    await stream.sync();
    await stream.close();
    stream = null;
    await retryBusy(platform, async () => {
      // Recheck the original baseline on *every* attempt, including after a
      // sharing violation. A process can still race the final OS operation.
      await checkBaseline(
        file,
        expected,
        "File changed during save. Use Save a copy.",
      );
      if (expected !== null) return fs.rename(tmp, file);
      try {
        await publishNewFile(tmp, file);
      } catch (error) {
        if (error.code === "EEXIST")
          throw Error("File changed during save. Use Save a copy.");
        throw error;
      }
    });
  } finally {
    await stream?.close();
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}
