// Cell tests — real `df`/`du` against a temp tree, so what passes here is what
// the app does on a real disk (dep/aio/docs/testing/cell-testing.md).
import { assertEquals, assertRejects } from "@std/assert";
import { testCell } from "aio/testing";
import { disk } from "./cell.ts";
import { withFakeBin } from "./fake-bin.test.helper.ts";

/** tmp/ big(600 KB) · mid(60 KB) · small(6 KB) · nested/deep(30 KB) */
const fixture = async () => {
  const root = await Deno.makeTempDir({ prefix: "spacy-" });
  const write = async (dir: string, kb: number) => {
    await Deno.mkdir(`${root}/${dir}`, { recursive: true });
    await Deno.writeFile(`${root}/${dir}/blob`, new Uint8Array(kb * 1024));
  };
  await write("big", 600);
  await write("mid", 60);
  await write("small", 6);
  await write("nested/deep", 30);
  return root;
};

testCell(disk, "refresh: measures the real partitions", async (t) => {
  await t.send.refresh();
  t.expect.state((s) => s.error === null);
  t.expect.state((s) => s.partitions.length > 0);
  t.expect.state((s) => s.partitions.some((p) => p.mount === "/"));
  t.expect.state((s) =>
    s.partitions.every((p) => p.total > 0 && p.used <= p.total)
  );
});

testCell(disk, "open: ranks the folders inside a real directory", async (t) => {
  const root = await fixture();
  await t.send.refresh();
  await t.send.open(root);

  t.expect.state((s) => s.error === null);
  t.expect.state((s) => s.scanning === false);
  t.expect.state((s) => s.path === root);
  t.expect.state((s) => s.mount !== null); // the partition the temp dir lives on
  t.expect.state((s) =>
    s.entries.map((e) => e.name).join() === "big,mid,nested,small"
  );
  t.expect.state((s) => s.entries[0].size > s.entries[1].size);
  t.expect.state((s) => s.entries[0].path === `${root}/big`);

  await Deno.remove(root, { recursive: true });
});

testCell(
  disk,
  "open: drills into a sub-folder and walks back up",
  async (t) => {
    const root = await fixture();
    await t.send.refresh();
    await t.send.open(`${root}/nested`);
    t.expect.state((s) => s.entries.map((e) => e.name).join() === "deep");
    t.expect.state((s) => s.path === `${root}/nested`);

    await t.send.open(root);
    t.expect.state((s) => s.entries.length === 4);

    await Deno.remove(root, { recursive: true });
  },
);

testCell(
  disk,
  "open: a missing folder reports an error, not a crash",
  async (t) => {
    await t.send.open("/nonexistent-spacy-path");
    t.expect.state((s) => typeof s.error === "string" && s.error.length > 0);
    t.expect.state((s) => s.entries.length === 0);
    t.expect.state((s) => s.scanning === false);
  },
);

testCell(
  disk,
  "open/reveal: refuse anything but an absolute path",
  async (t) => {
    await t.expect.rejects(() => t.send.open("relative/dir"), /absolute path/);
    await t.expect.rejects(() => t.send.reveal("--help"), /absolute path/);
    await t.expect.rejects(
      () => t.send.open(42 as unknown as string),
      /absolute path/,
    );
    t.expect.state((s) => s.path === null && s.scanning === false);
  },
);

testCell(disk, "cancel: back to the partition overview", async (t) => {
  const root = await fixture();
  await t.send.refresh();
  await t.send.open(root);
  await t.send.cancel();
  t.expect.state((s) =>
    s.path === null && s.mount === null && s.entries.length === 0
  );
  t.expect.state((s) => s.partitions.length > 0); // measurements survive

  await Deno.remove(root, { recursive: true });
});

testCell(disk, "cancel: lands mid-scan and leaves at once", async (t) => {
  await t.send.refresh();
  const scanning = t.send.open("/"); // minutes on a big disk
  // A user clicks Cancel only once "scanning …" is on screen. (A sync send in
  // the SAME tick commits before open's first writes — docs/testing/cell-testing.md.)
  while (!t.getState().scanning) await new Promise((r) => setTimeout(r, 1));
  await t.send.cancel();
  await scanning;
  t.expect.state((s) =>
    s.path === null && s.scanning === false && s.error === null
  );
});

// Regression: the superseded call used to clear `scanning` because both calls
// shared one path — the newer scan then showed "No sub-folders here." mid-run.
testCell(
  disk,
  "open: same folder twice — the first never ends the second",
  async (t) => {
    await t.send.refresh();
    const first = t.send.open("/");
    const second = t.send.open("/");
    await first;
    t.expect.state((s) => s.scanning === true && s.path === "/");
    await t.send.cancel();
    await second;
    t.expect.state((s) => s.scanning === false);
  },
);

testCell(
  disk,
  "open: a path outside every partition is its own root",
  async (t) => {
    await t.send.open("/nonexistent-spacy-path");
    t.expect.state((s) => s.mount === "/nonexistent-spacy-path");
  },
);

Deno.test("scanFolders: an aborted scan kills du and rejects", async () => {
  const { scanFolders } = await import("./disk.server.ts");
  const abort = new AbortController();
  const scanning = scanFolders("/", abort.signal); // minutes on a big disk
  abort.abort();
  await assertRejects(() => scanning);
});

testCell(
  disk,
  "open: an incomplete scan keeps its results and says so",
  async (t) => {
    await withFakeBin(
      "du",
      "printf '9\\t/x/a\\n9\\t/x\\n'; echo 'du: /x/b: denied' >&2; exit 1",
      () => t.send.open("/x"),
    );
    t.expect.state((s) => s.partial && s.error === null);
    t.expect.state((s) => s.entries.map((e) => e.name).join() === "a");
    await t.send.cancel();
    t.expect.state((s) => s.partial === false);
  },
);

testCell(
  disk,
  "refresh: leaves a folder whose partition is gone",
  async (t) => {
    const df = (mount: string) => `echo "/dev/x ext4 100 60 40 60% ${mount}"`;
    await withFakeBin("df", df("/usb"), () => t.send.refresh());
    await withFakeBin(
      "du",
      "printf '9\\t/usb/a\\n'",
      () => t.send.open("/usb"),
    );
    t.expect.state((s) => s.mount === "/usb" && s.entries.length === 1);
    await withFakeBin("df", df("/other"), () => t.send.refresh());
    t.expect.state((s) =>
      s.path === null && s.mount === null && s.entries.length === 0
    );
  },
);

Deno.test("listPartitions: gives up on a df that never answers", async () => {
  const { listPartitions } = await import("./disk.server.ts");
  await withFakeBin("df", "exec sleep 30", async () => {
    await assertRejects(() => listPartitions(200), Error, "timed out");
  });
});

// The macOS and Windows scans use only portable calls, so they run here too.
Deno.test("macPartitions: sizes each volume, skips one it cannot measure", async () => {
  const { macPartitions } = await import("./disk.server.ts");
  await withFakeBin(
    "mount",
    "echo '/dev/d1 on / (apfs, local)'; echo '/dev/d2 on /nonexistent-spacy-path (apfs, local)'",
    async () => {
      const parts = await macPartitions(new AbortController().signal);
      assertEquals(parts.map((p) => p.mount), ["/"]);
      assertEquals(parts[0].total >= parts[0].used + parts[0].free, true);
    },
  );
});

Deno.test("winScan: sums each subfolder, never follows a link", async () => {
  const { winScan } = await import("./disk.server.ts");
  const root = await fixture();
  await Deno.symlink(`${root}/big`, `${root}/small/link`);
  const { entries, partial } = await winScan(
    root,
    new AbortController().signal,
  );
  const kb = Object.fromEntries(entries.map((e) => [e.name, e.size / 1024]));
  assertEquals(kb, { big: 600, mid: 60, small: 6, nested: 30 });
  assertEquals(partial, false);
  await Deno.remove(root, { recursive: true });
});

Deno.test({
  name: "winScan: reports a subfolder it cannot read",
  ignore: Deno.uid() === 0, // root reads everything
  fn: async () => {
    const { winScan } = await import("./disk.server.ts");
    const root = await fixture();
    await Deno.chmod(`${root}/nested/deep`, 0);
    const scan = await winScan(root, new AbortController().signal);
    assertEquals(scan.partial, true);
    assertEquals(scan.entries.length, 4);
    await Deno.chmod(`${root}/nested/deep`, 0o755);
    await Deno.remove(root, { recursive: true });
  },
});

Deno.test("winScan: an aborted walk rejects", async () => {
  const { winScan } = await import("./disk.server.ts");
  const root = await fixture();
  await assertRejects(() => winScan(root, AbortSignal.abort()));
  await Deno.remove(root, { recursive: true });
});

Deno.test("revealInFileManager: refuses anything that is not a folder", async () => {
  const { revealInFileManager } = await import("./disk.server.ts");
  await assertRejects(
    () => revealInFileManager("/nonexistent-spacy-path"),
    Deno.errors.NotFound,
  );
  await assertRejects(
    () => revealInFileManager(new URL(import.meta.url).pathname),
    Error,
    "not a folder",
  );
});

// The Safety kata (.katana/app.md), enforced mechanically. An allowlist, so a
// NEW way to write or delete fails too: only these Deno APIs, this one `node:`
// import and these commands may appear in the app's source. A future "just add a
// delete button" fails here before it ever meets a user's disk.
const SAFE_DENO = /^Deno\.(args|build|Command|exit|lstat|readDir|stat)\b/;
const SAFE_NODE = 'const { statfs } = await import("node:fs/promises")';
const SAFE_COMMAND = /^stdoutOf\(\s*"(df|du|mount|powershell)"/;

const violations = (source: string): string[] => {
  const code = source
    .replaceAll(/^\s*(\/\/|\/?\*).*$/gm, "") // whole-line comments
    .replaceAll(SAFE_NODE, "")
    .replace("new Deno.Command(cmd, {", ""); // the one spawn, inside stdoutOf
  const each = (word: RegExp, safe: RegExp) =>
    [...code.matchAll(word)]
      .map((m) => code.slice(m.index, m.index + 60))
      .filter((at) => !safe.test(at));
  return [
    ...each(/\bDeno\b/g, SAFE_DENO),
    ...each(/\bstdoutOf\(/g, SAFE_COMMAND),
    ...each(/\bnode:|\bDeno\.Command\b|\b(runCommand|spawn)\b/g, /^$/),
  ];
};

Deno.test("safety: the check itself catches every way to write or delete", () => {
  [
    'Deno.remove("/x")',
    'Deno.removeSync("/x")',
    'Deno.open("/x", { write: true })',
    'Deno["remove"]("/x")',
    "const { remove } = Deno;",
    'import { rm } from "node:fs/promises";',
    'new Deno.Command("rm", { args: ["/x"] })',
    'stdoutOf("sh", ["-c", "rm /x"])',
    'spawn("rm", ["/x"])',
  ].forEach((bad) => assertEquals(violations(bad).length > 0, true, bad));
  assertEquals(violations('// no Deno APIs\nstdoutOf("du", [])'), []);
});

Deno.test("safety: no source file can delete, write or move anything", async () => {
  const offenders: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for await (const e of Deno.readDir(dir)) {
      const path = `${dir}/${e.name}`;
      if (e.isDirectory) await walk(path);
      else if (/\.tsx?$/.test(e.name) && !e.name.includes(".test.")) {
        offenders.push(...violations(await Deno.readTextFile(path)));
      }
    }
  };
  await walk(new URL(".", import.meta.url).pathname);
  assertEquals(offenders, []);
});

Deno.test("safety: the cell exposes measure/show verbs only", () => {
  const methods = Object.keys(disk).filter((k) => k !== "__aio" && k !== "fx");
  assertEquals(methods.sort(), ["cancel", "open", "refresh", "reveal"]);
});
