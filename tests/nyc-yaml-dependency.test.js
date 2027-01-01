import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const fromIstanbul = createRequire(require.resolve("babel-plugin-istanbul"));
const loader = "@istanbuljs/load-nyc-config";
const { loadNycConfig } = fromIstanbul(loader);

test("NYC and cosmiconfig resolve the same YAML parser", () => {
  const fromNyc = createRequire(fromIstanbul.resolve(loader));
  const fromCosmiconfig = createRequire(require.resolve("cosmiconfig"));
  expect(fromNyc.resolve("js-yaml")).toBe(fromCosmiconfig.resolve("js-yaml"));
});

async function loadFixture(yaml) {
  const cwd = await mkdtemp(join(tmpdir(), "uo-nyc-yaml-"));
  try {
    // Keep NYC's upward package discovery inside the fixture.
    await writeFile(join(cwd, "package.json"), "{}");
    await writeFile(join(cwd, ".nycrc.yaml"), yaml);
    return await loadNycConfig({ cwd, nycrcPath: ".nycrc.yaml" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("NYC reads YAML coverage options and normalizes field names and lists", async () => {
  await expect(
    loadFixture(
      "check-coverage: true\nlines: 85\ninclude: 'src/**/*.js'\nreporter: [text, lcov]\n",
    ),
  ).resolves.toMatchObject({
    checkCoverage: true,
    lines: 85,
    include: ["src/**/*.js"],
    reporter: ["text", "lcov"],
  });
});

test("NYC rejects legacy JavaScript-specific YAML tags", async () => {
  await expect(loadFixture("exclude: !!js/regexp /sample/\n")).rejects.toThrow(
    /unknown.*tag.*js\/regexp/iu,
  );
});
