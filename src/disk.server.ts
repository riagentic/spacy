// Server-only IO — Deno subprocesses and fs reads. Cell methods dynamic-import
// this file, so the `.server.ts` suffix keeps it out of the browser bundle
// entirely (dep/aio/docs/build/imports.md §2).
//
// READ-ONLY BY CONSTRUCTION: spacy only ever measures (`df`, `mount`, `du`,
// statfs, PowerShell `Get-CimInstance`, directory reads) and shows (aio's
// `openExternal`). Nothing here can write, move or remove a file — see
// .katana/app.md ("Safety").
import { log } from "aio/log";
import {
  type Entry,
  parseDf,
  parseDu,
  parseMount,
  parseWinDisks,
  type Partition,
  rank,
  reclaimable,
  revealTarget,
  type Scan,
  TOP_N,
  trimSlash,
  unreadable,
} from "./disk.ts";

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

/** One record per incomplete measurement. A count, not the paths: folder names
 *  are private. */
const warnPartial = (cmd: string, count: number): void =>
  log.warn("disk", `${cmd} could not read everything`, { unreadable: count });

/** stdout of `cmd`. Non-zero exit with output is `partial` (`du` on unreadable
 *  subtrees still reports everything it could measure — partial truth beats an
 *  error screen); no output at all is the failure. */
const stdoutOf = async (
  cmd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ out: string; partial: boolean }> => {
  const { code, stdout, stderr } = await new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal,
  }).output();
  const out = decode(stdout);
  const err = decode(stderr).trim();
  if (out.trim()) {
    const missed = code === 0 || signal?.aborted ? 0 : unreadable(err);
    if (missed) warnPartial(cmd, missed);
    return { out, partial: missed > 0 };
  }
  throw new Error(
    `${cmd} failed (exit ${code})${err ? `: ${err.split("\n")[0]}` : ""}`,
  );
};

/** macOS: the browsable volumes from `mount`, sized by statfs. */
export const macPartitions = async (
  signal: AbortSignal,
): Promise<Partition[]> => {
  const { statfs } = await import("node:fs/promises");
  const sized = await Promise.all(
    parseMount((await stdoutOf("mount", [], signal)).out).map(async (m) => {
      const f = await statfs(m.mount).catch(() => null);
      return f && {
        ...m,
        total: f.blocks * f.bsize,
        used: (f.blocks - f.bfree) * f.bsize,
        free: f.bavail * f.bsize,
      };
    }),
  );
  const found = sized.filter((p) => p !== null);
  if (found.length < sized.length) {
    warnPartial("statfs", sized.length - found.length);
  }
  return reclaimable(found);
};

const WIN_DISKS = "ConvertTo-Json -Compress -InputObject @(Get-CimInstance " +
  "Win32_LogicalDisk | Select-Object DeviceID,FileSystem,Size,FreeSpace,DriveType)";

const measure = async (signal: AbortSignal): Promise<Partition[]> => {
  switch (Deno.build.os) {
    case "windows":
      return parseWinDisks(
        (await stdoutOf("powershell", [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          WIN_DISKS,
        ], signal)).out,
      );
    case "darwin":
      return macPartitions(signal);
    default:
      // -P: stable one-line POSIX records · -T: fstype (drops pseudo-fs) · -B1: bytes
      return parseDf((await stdoutOf("df", ["-PT", "-B1"], signal)).out);
  }
};

const DF_TIMEOUT_MS = 10_000;

/** Every real partition with its utilization. */
export const listPartitions = async (
  timeoutMs = DF_TIMEOUT_MS,
): Promise<Partition[]> => {
  // Bounded: a dead network mount (NFS/CIFS/SMB) blocks df/statfs forever —
  // possibly in an unkillable state, so the deadline is raced, not just signalled.
  const signal = AbortSignal.timeout(timeoutMs);
  const deadline = new Promise<null>((r) =>
    signal.addEventListener("abort", () => r(null), { once: true })
  );
  const res = await Promise.race([measure(signal), deadline]);
  if (res === null || signal.aborted) {
    throw new Error(
      `df timed out after ${
        timeoutMs / 1000
      }s — a network mount is not responding`,
    );
  }
  return res;
};

/** Bytes under `path`, never following a link or junction (no double count,
 *  no escape from the tree). Whatever cannot be read counts as 0 and is
 *  reported through `skip`. */
const sizeOf = async (
  path: string,
  signal: AbortSignal,
  skip: () => void,
): Promise<number> => {
  let total = 0;
  try {
    for await (const e of Deno.readDir(path)) {
      signal.throwIfAborted();
      const child = `${trimSlash(path)}/${e.name}`;
      if (e.isDirectory && !e.isSymlink) {
        total += await sizeOf(child, signal, skip);
      } else if (e.isFile) {
        total += (await Deno.lstat(child).catch(skip))?.size ?? 0;
      }
    }
  } catch (err) {
    if (signal.aborted) throw err;
    skip();
  }
  return total;
};

/** Windows has no `du`: walk each direct subfolder. */
export const winScan = async (
  path: string,
  signal: AbortSignal,
): Promise<Scan> => {
  let missed = 0;
  const dirs: Entry[] = [];
  for await (const e of Deno.readDir(path)) {
    if (!e.isDirectory || e.isSymlink) continue;
    dirs.push({ path: `${trimSlash(path)}/${e.name}`, name: e.name, size: 0 });
  }
  const entries = await Promise.all(dirs.map(async (d) => ({
    ...d,
    size: await sizeOf(d.path, signal, () => {
      missed++;
    }),
  })));
  if (missed) warnPartial("folder walk", missed);
  return { entries, partial: missed > 0 };
};

/**
 * The `top` biggest folders directly inside `path`. Aborting `signal` stops the
 * work — kills `du` — (the cell passes `s.$signal`, so a newer navigation or
 * Cancel stops the IO, not just the result).
 */
export const scanFolders = async (
  path: string,
  signal: AbortSignal,
  top: number = TOP_N,
): Promise<Scan> => {
  if (Deno.build.os === "windows") {
    const { entries, partial } = await winScan(path, signal);
    return { entries: rank(entries, top), partial };
  }
  // -x same mount · depth 1 direct children · BSD du counts KiB, GNU bytes
  const [args, unit] = Deno.build.os === "darwin"
    ? [["-x", "-d", "1", "-k", path], 1024]
    : [["-x", "--max-depth=1", "--block-size=1", path], 1];
  const { out, partial } = await stdoutOf("du", args, signal);
  return { entries: parseDu(out, path, top, unit), partial };
};

/**
 * Show `path` in the desktop's own file manager (Cinnamon → nemo, macOS →
 * Finder, Windows → Explorer) via aio's per-OS `openExternal`
 * (dep/aio/docs/state/methods.md § Long-running server work). It only opens a
 * window, and rejects when the opener fails.
 */
export const revealInFileManager = async (path: string): Promise<void> => {
  if (!(await Deno.stat(path)).isDirectory) {
    throw new Error(`not a folder: ${path}`);
  }
  const { openExternal } = await import("aio/server");
  await openExternal(revealTarget(path, Deno.build.os));
};
