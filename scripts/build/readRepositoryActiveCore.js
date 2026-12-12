import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import oxigraph from "oxigraph";

const policy = "https://haddenindustries.com/ontology/policy#";
const activation = "https://haddenindustries.com/ontology/policy/activation/";
const core = "https://haddenindustries.com/ontology/universal/core/";
const publicRoot = "https://haddenindustries.com/ontology/";
const named = oxigraph.namedNode;

/**
 * Read the unique reviewed current Core identity using the installed Turtle parser.
 * The registry owns selection; filenames and available artifacts never choose it.
 * The caller must compare the digest with its authoritative captured bytes.
 *
 * @param {string} repositoryRoot - Repository containing policy/activation.ttl.
 * @returns {Promise<{relativePath: string, digest: string, activeVersionIri: string, ontologyIri: string}>}
 * The authored ontology IRI is returned with its exact reviewed lexical slash form.
 */
export async function readRepositoryActiveCore(repositoryRoot) {
  const bytes = await readFile(
    join(repositoryRoot, "policy", "activation.ttl"),
  );
  const store = new oxigraph.Store();
  const invalid = (message) =>
    new Error(`Invalid repository active Core: ${message}`);
  try {
    store.load(bytes, {
      format: "text/turtle",
      base_iri: pathToFileURL(resolve(repositoryRoot, "policy/activation.ttl"))
        .href,
    });
    const type = named("http://www.w3.org/1999/02/22-rdf-syntax-ns#type");
    const current = named(`${activation}ActiveSet`);
    const members = store
      .match(current, named(`${policy}module`), null)
      .map((q) => q.object);
    const owned = store
      .match(null, type, named(`${policy}OwnedModule`))
      .map((q) => q.subject);
    if (
      !store.match(current, type, named(`${policy}ActiveSet`)).length ||
      !members.length ||
      [...members, ...owned].some((term) => term.termType !== "NamedNode") ||
      members.length !== owned.length ||
      members.some((member) => !owned.some((term) => term.equals(member)))
    )
      throw invalid("current ActiveSet must account for every owned module.");
    function single(subject, predicate, termType, namespace = policy) {
      const values = store
        .match(subject, named(`${namespace}${predicate}`), null)
        .map((q) => q.object);
      if (values.length !== 1 || values[0].termType !== termType)
        throw invalid(`expected one ${termType} ${predicate}.`);
      const datatype = values[0].datatype?.value;
      if (
        datatype === "http://www.w3.org/2001/XMLSchema#normalizedString" ||
        datatype === "http://www.w3.org/2001/XMLSchema#token"
      ) {
        const text = values[0].value.replace(/[\t\n\r]/gu, " ");
        return datatype.endsWith("#token")
          ? text
              .replace(
                // RDFLib uses Python strip (including C0 separators), then
                // collapses ASCII spaces. JS trim would also remove U+FEFF.
                // eslint-disable-next-line no-control-regex
                /^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu,
                "",
              )
              .replace(/ +/gu, " ")
          : text;
      }
      return values[0].value;
    }
    // Keep the registry admission contract aligned with load_owned_modules;
    // selecting Core must not silently admit an invalid sibling binding.
    const modules = members.map((member) => {
      const namespaces = store.match(
        member,
        named(`${policy}ownedNamespace`),
        null,
      );
      if (
        !namespaces.length ||
        namespaces.some(({ object }) => object.termType !== "NamedNode")
      )
        throw invalid("expected owned namespace IRIs for every module.");
      single(
        member,
        "label",
        "Literal",
        "http://www.w3.org/2000/01/rdf-schema#",
      );
      if (store.match(member, named(`${policy}isoNaming`), null).length > 1)
        throw invalid("expected at most one isoNaming value.");
      const ontologyIri = single(member, "ontologyIri", "NamedNode");
      const workingPath = single(member, "workingPath", "Literal");
      if (!/^(?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_.-]+\.owl$/u.test(workingPath))
        throw invalid("invalid working path.");
      const relativePath = single(member, "activeArtifactPath", "Literal");
      const activeVersionIri = single(member, "activeVersionIri", "NamedNode");
      const digest = single(member, "activeContentDigest", "Literal");
      const coordinates = /^src\/((?:[A-Za-z0-9_-]+\/)+)(\d{8})$/u.exec(
        relativePath,
      );
      if (!coordinates) throw invalid("expected a reviewed dated source path.");
      const [, family, version] = coordinates;
      const date = `${version.slice(0, 4)}-${version.slice(4, 6)}-${version.slice(6, 8)}`;
      const instant = new Date(`${date}T00:00:00.000Z`);
      if (
        version.startsWith("0000") ||
        Number.isNaN(instant.valueOf()) ||
        instant.toISOString().slice(0, 10) !== date
      )
        throw invalid("invalid active date.");
      if (
        ontologyIri.replace(/\/$/u, "") !== publicRoot + family.slice(0, -1) ||
        activeVersionIri.replace(/\/$/u, "") !== publicRoot + family + version
      )
        throw invalid("active path, version and ontology IRI disagree.");
      if (!/^sha256:[0-9a-f]{64}$/u.test(digest))
        throw invalid("invalid active SHA-256 digest.");
      return {
        relativePath,
        activeVersionIri,
        digest,
        ontologyIri,
        workingPath,
      };
    });
    for (const binding of ["relativePath", "workingPath", "ontologyIri"]) {
      const values = modules.map((module) =>
        binding === "ontologyIri"
          ? module[binding].replace(/\/$/u, "")
          : module[binding],
      );
      if (new Set(values).size !== values.length)
        throw invalid(`repeated ${binding} binding.`);
    }
    const coreModules = modules.filter(
      ({ ontologyIri }) =>
        ontologyIri === core || ontologyIri === core.slice(0, -1),
    );
    if (coreModules.length !== 1)
      throw invalid("expected one current Core module.");
    const { relativePath, digest, activeVersionIri, ontologyIri } =
      coreModules[0];
    return { relativePath, digest, activeVersionIri, ontologyIri };
  } finally {
    store.free();
  }
}
