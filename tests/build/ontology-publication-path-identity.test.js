import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inspectOntologyPublicationPath,
  sameOntologyPublicationPath,
} from "../../scripts/ontologyPublicationPathIdentity.js";

test("matches native aliases and preserves the exact unresolved suffix", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-path-identity-"));
  try {
    const source = join(root, "preview");
    const alias = join(root, "alias");
    await mkdir(source);
    await symlink(
      source,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const direct = await inspectOntologyPublicationPath(source);
    expect(direct.kind).toBe("directory");
    expect(
      sameOntologyPublicationPath(
        direct,
        await inspectOntologyPublicationPath(alias),
      ),
    ).toBe(true);

    const unresolved = await inspectOntologyPublicationPath(
      join(source, "release-work", "output"),
    );
    expect(unresolved.kind).toBe("missing");
    expect(unresolved.unresolvedComponents).toEqual(["release-work", "output"]);
    expect(
      sameOntologyPublicationPath(
        unresolved,
        await inspectOntologyPublicationPath(
          join(alias, "release-work", "output"),
        ),
      ),
    ).toBe(true);
    expect(
      sameOntologyPublicationPath(
        unresolved,
        await inspectOntologyPublicationPath(
          join(alias, "release-worK", "output"),
        ),
      ),
    ).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("use exact canonical spelling when native identity is unavailable", () => {
  const inspected = {
    existingCanonicalPath: "C:/checkout/Release",
    ancestorIdentity: null,
    unresolvedComponents: [],
    kind: "directory",
  };
  expect(sameOntologyPublicationPath(inspected, { ...inspected })).toBe(true);
  expect(
    sameOntologyPublicationPath(inspected, {
      ...inspected,
      existingCanonicalPath: "C:/checkout/release",
    }),
  ).toBe(false);
});

test("refuses a dangling ancestor and classifies an existing non-directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-path-kind-"));
  try {
    const alias = join(root, "dangling");
    await symlink(
      join(root, "absent"),
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      inspectOntologyPublicationPath(join(alias, "publication")),
    ).rejects.toThrow(/dangling path alias/u);
    const file = join(root, "file");
    await writeFile(file, "");
    expect((await inspectOntologyPublicationPath(file)).kind).toBe("file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
