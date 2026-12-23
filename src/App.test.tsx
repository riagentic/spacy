// UI tests — the app driven the way a user drives it, no selectors
// (dep/aio/docs/testing/ui-testing.md). Folder scans run against a real temp
// tree so they are instant and deterministic.
import { assert } from "@std/assert";
import { testUI, type UISurfaceNode } from "aio/testing";
import App from "./App.tsx";
import { disk } from "./cell.ts";
import { withFakeBin } from "./fake-bin.test.helper.ts";

const fixture = async () => {
  const root = await Deno.makeTempDir({ prefix: "spacy-ui-" });
  const write = async (dir: string, kb: number) => {
    await Deno.mkdir(`${root}/${dir}`, { recursive: true });
    await Deno.writeFile(`${root}/${dir}/blob`, new Uint8Array(kb * 1024));
  };
  await write("big", 600);
  await write("small", 6);
  await write("nested/deep", 30);
  return root;
};

const names = (
  ui: { surface: () => UISurfaceNode },
  component: string,
): string[] => {
  const walk = (node: UISurfaceNode): UISurfaceNode[] => [
    node,
    ...node.children.flatMap(walk),
  ];
  const found = walk(ui.surface()).find((n) => n.component === component);
  return (found?.elements ?? []).map((e) => e.name);
};

testUI(App, "shows utilization for every partition", async (ui) => {
  await disk.refresh();
  await ui.settle();

  assert(disk.partitions.length > 0, "expected at least one partition");
  const cards = names(ui, "Partitions");
  disk.partitions.forEach((p) =>
    assert(cards.includes(`partition-${p.mount}`), p.mount)
  );
  // every card carries mount, size and a percentage
  assert(/\d+%/.test(ui.surface().text ?? ""));
});

testUI(App, "selecting a partition explores it", async (ui) => {
  const root = await fixture();
  await disk.refresh();
  await ui.settle();

  const smallest = [...disk.partitions].sort((a, b) => a.used - b.used)[0];
  ui.Partitions[`partition-${smallest.mount}`].click();
  await ui.waitFor(() => disk.path === smallest.mount);

  // A new navigation supersedes a running scan — no stale results, no waiting.
  await disk.open(root);
  await ui.expectCell(disk, (s) => s.path === root && s.scanning === false);
  assert(root.startsWith(disk.mount ?? "none"), String(disk.mount));

  await Deno.remove(root, { recursive: true });
});

testUI(
  App,
  "ranks the top folders, drills in, and walks back up",
  async (ui) => {
    const root = await fixture();
    await disk.refresh();
    await disk.open(root);
    await ui.settle();

    // biggest first, each row with its own File Manager button
    const rows = names(ui, "Folders");
    assert(
      rows.includes("open-big") && rows.includes("reveal-big"),
      rows.join(","),
    );
    assert(rows.includes("open-nested") && rows.includes("reveal-nested"));
    assert(disk.entries[0].name === "big");
    assert(ui.Folders.folders.text.startsWith("1big"), ui.Folders.folders.text);

    ui.Folders["open-nested"].click();
    await ui.expectCell(
      disk,
      (s) => s.path === `${root}/nested` && s.scanning === false,
    );
    assert(names(ui, "Folders").includes("open-deep"));

    ui.Trail.up.click();
    await ui.expectCell(disk, (s) => s.path === root && s.scanning === false);
    assert(names(ui, "Folders").includes("open-big"));

    await Deno.remove(root, { recursive: true });
  },
);

testUI(
  App,
  "File Manager opens exactly the folder it sits on",
  async (ui) => {
    const root = await fixture();
    await disk.refresh();
    await disk.open(root);
    await ui.settle();

    // A stand-in opener records its argument — the real one opens a window.
    const opened = `${root}/opened`;
    await Deno.writeTextFile(opened, "");
    const openedPath = () => Deno.readTextFileSync(opened);
    await withFakeBin("xdg-open", `printf %s "$1" > "${opened}"`, async () => {
      ui.Trail["reveal-here"].click();
      await ui.waitFor(() => openedPath() === root);
      ui.Folders["reveal-big"].click();
      await ui.waitFor(() => openedPath() === `${root}/big`);
    });
    assert(disk.error === null, String(disk.error));

    await Deno.remove(root, { recursive: true });
  },
);

testUI(App, "states plainly that it never deletes", async (ui) => {
  await ui.settle();
  assert(ui.html().includes("never deletes anything"));
});

testUI(
  App,
  "Cancel stops a long scan and returns to the overview",
  async (ui) => {
    await disk.refresh();
    await ui.settle();
    ui.Partitions["partition-/"].click(); // minutes of real du — cancelled below
    await ui.waitFor(() => disk.scanning);
    assert(ui.html().includes("scanning /"));
    ui.App.cancel.click();
    await ui.expectCell(disk, (s) => s.path === null && s.scanning === false);
    assert(ui.html().includes("Pick a partition"));
  },
);

testUI(App, "the breadcrumb jumps straight back to any level", async (ui) => {
  const root = await fixture();
  await disk.refresh();
  await disk.open(`${root}/nested/deep`);
  await ui.settle();
  ui.Trail[`trail-${root}`].click();
  await ui.expectCell(disk, (s) => s.path === root && s.scanning === false);
  assert(names(ui, "Folders").includes("open-big"));
  await Deno.remove(root, { recursive: true });
});

testUI(App, "a failed scan is shown, not swallowed", async (ui) => {
  await disk.open("/nonexistent-spacy-path");
  await ui.settle();
  assert(ui.App.error.text.includes("du failed"), ui.App.error.text);
});

testUI(App, "an unreadable folder never looks empty", async (ui) => {
  const denied = "echo 'du: denied' >&2; exit 1";
  await withFakeBin(
    "du",
    `printf '0\\t/x\\n'; ${denied}`,
    () => disk.open("/x"),
  );
  await ui.settle();
  assert(ui.html().includes("be read."), ui.html());
  assert(!ui.html().includes("No sub-folders"));

  await withFakeBin(
    "du",
    `printf '9\\t/x/a\\n'; ${denied}`,
    () => disk.open("/x"),
  );
  await ui.settle();
  assert(names(ui, "Folders").includes("open-a"));
  assert(ui.html().includes("sizes may be too small"));
});

testUI(App, "an empty folder says so", async (ui) => {
  const root = await Deno.makeTempDir({ prefix: "spacy-ui-" });
  await disk.open(root);
  await ui.settle();
  assert(ui.html().includes("No sub-folders here."));
  await Deno.remove(root, { recursive: true });
});

testUI(App, "⟳ Refresh measures the partitions", async (ui) => {
  ui.App.refresh.click();
  await ui.expectCell(disk, (s) => s.partitions.length > 0);
  assert(names(ui, "Partitions").some((n) => n.startsWith("partition-")));
});

testUI(App, "a failed refresh is shown, not swallowed", async (ui) => {
  // No `df` on PATH — the same path a missing or broken df takes.
  const path = Deno.env.get("PATH") ?? "";
  Deno.env.set("PATH", "/nonexistent-spacy-bin");
  try {
    ui.App.refresh.click();
    await ui.expectCell(disk, (s) => s.error !== null);
  } finally {
    Deno.env.set("PATH", path);
  }
  await ui.settle();
  assert(ui.App.error.text.includes("df"), ui.App.error.text);
});
