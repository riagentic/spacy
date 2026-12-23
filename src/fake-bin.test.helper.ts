// Test helper — puts a stand-in command first on PATH, so a test can show what
// the app does when `df`, `du` or the file-manager opener behaves in a way this
// machine's real one does not.

/** Run `body` while `name` is the shell script `script`. */
export const withFakeBin = async (
  name: string,
  script: string,
  body: () => Promise<void>,
): Promise<void> => {
  const dir = await Deno.makeTempDir({ prefix: "spacy-bin-" });
  const path = Deno.env.get("PATH") ?? "";
  await Deno.writeTextFile(`${dir}/${name}`, `#!/bin/sh\n${script}\n`, {
    mode: 0o755,
  });
  Deno.env.set("PATH", `${dir}:${path}`);
  try {
    await body();
  } finally {
    Deno.env.set("PATH", path);
    await Deno.remove(dir, { recursive: true });
  }
};
