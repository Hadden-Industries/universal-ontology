import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildWebsite } from "../../scripts/build/createWebsiteConfig.js";

const execute = promisify(execFile);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "uo-source-output-admission-"));
  const files = new Map();
  for (const name of ["src", "selected", "selected/nested"]) {
    const directory = join(root, name);
    await mkdir(directory, { recursive: true });
    for (const [file, content] of [
      [
        "index.html",
        "<!doctype html><html><head><title>Source</title></head><body>Retained source</body></html>",
      ],
      ["sentinel.txt", `retained ${name}`],
    ]) {
      const path = join(directory, file);
      await writeFile(path, content);
      files.set(path, Buffer.from(content));
    }
  }
  const headPartialPath = join(root, "head.html");
  await writeFile(headPartialPath, '<meta name="fixture" content="retained">');
  return { root, headPartialPath, files };
}

test.each([
  ["default source", "src", "src"],
  ["selected source", "selected", "selected"],
  ["default source while selecting another tree", "selected", "src"],
  ["selected source descendant", "selected", "selected/nested"],
  ["selected source ancestor", "selected/nested", "selected"],
  ["aliased selected source", "source-alias", "selected"],
  ["default output redirected onto source", "src", "dist"],
])(
  "refuses website output overlapping %s before inventory or Vite clearing",
  async (_name, source, output) => {
    const state = await fixture();
    let inventoryCalls = 0;
    try {
      if (output === "dist")
        await symlink(
          join(state.root, "src"),
          join(state.root, "dist"),
          process.platform === "win32" ? "junction" : "dir",
        );
      if (source === "source-alias")
        await symlink(
          join(state.root, "selected"),
          join(state.root, source),
          process.platform === "win32" ? "junction" : "dir",
        );
      let refusal;
      try {
        await buildWebsite({
          repositoryDirectory: state.root,
          sourceDirectory: join(state.root, source),
          outputDirectory: join(state.root, output),
          headPartialPath: state.headPartialPath,
          onSourceInventory() {
            inventoryCalls++;
          },
        });
      } catch (error) {
        refusal = error;
      }
      expect({ refused: Boolean(refusal), inventoryCalls }).toEqual({
        refused: true,
        inventoryCalls: 0,
      });
      expect(refusal.message).toMatch(/website.*source tree/iu);
      for (const [path, bytes] of state.files)
        expect(await readFile(path)).toEqual(bytes);
      await expect(readdir(join(state.root, ".sdlc"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  },
);

test.each(["src", "selected/nested"])(
  "retains disjoint website output for %s",
  async (source) => {
    const state = await fixture();
    try {
      await execute(process.execPath, [
        fileURLToPath(new URL("./run-vite-build.js", import.meta.url)),
        state.root,
        join(state.root, source),
        join(state.root, "preview"),
        state.headPartialPath,
      ]);
      await expect(
        readFile(join(state.root, "preview/index.html"), "utf8"),
      ).resolves.toContain("Retained source");
      for (const [path, bytes] of state.files)
        expect(await readFile(path)).toEqual(bytes);
    } finally {
      await rm(state.root, { recursive: true, force: true });
    }
  },
);
