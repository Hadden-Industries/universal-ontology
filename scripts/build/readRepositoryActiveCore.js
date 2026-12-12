import { readFile } from "node:fs/promises";
import { join } from "node:path";
import oxigraph from "oxigraph";

const policy = "https://haddenindustries.com/ontology/policy#";
const activation = "https://haddenindustries.com/ontology/policy/activation/";
const core = "https://haddenindustries.com/ontology/universal/core/";
const named = oxigraph.namedNode;

/**
 * Read the unique reviewed current Core identity using the installed Turtle parser.
 * The registry owns selection; filenames and available artifacts never choose it.
 * The caller must compare the digest with its authoritative captured bytes.
 *
 * @param {string} repositoryRoot - Repository containing policy/activation.ttl.
 * @returns {Promise<{relativePath: string, digest: string, activeVersionIri: string}>}
 */
export async function readRepositoryActiveCore(repositoryRoot) {
  const bytes = await readFile(
    join(repositoryRoot, "policy", "activation.ttl"),
  );
  const store = new oxigraph.Store();
  const invalid = (message) =>
    new Error(`Invalid repository active Core: ${message}`);
  try {
    store.load(bytes, { format: "text/turtle" });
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
    function single(subject, predicate, termType) {
      const values = store
        .match(subject, named(`${policy}${predicate}`), null)
        .map((q) => q.object);
      if (values.length !== 1 || values[0].termType !== termType)
        throw invalid(`expected one ${termType} ${predicate}.`);
      return values[0].value;
    }
    const coreModules = members.filter((member) => {
      const ontologyIri = single(member, "ontologyIri", "NamedNode");
      return ontologyIri === core || ontologyIri === core.slice(0, -1);
    });
    if (coreModules.length !== 1)
      throw invalid("expected one current Core module.");
    const module = coreModules[0];
    const relativePath = single(module, "activeArtifactPath", "Literal");
    const activeVersionIri = single(module, "activeVersionIri", "NamedNode");
    const digest = single(module, "activeContentDigest", "Literal");
    const version = /^src\/universal\/core\/(\d{8})$/u.exec(relativePath)?.[1];
    if (!version)
      throw invalid("expected a dated path under src/universal/core.");
    const date = `${version.slice(0, 4)}-${version.slice(4, 6)}-${version.slice(6, 8)}`;
    const instant = new Date(`${date}T00:00:00.000Z`);
    if (
      version.startsWith("0000") ||
      Number.isNaN(instant.valueOf()) ||
      instant.toISOString().slice(0, 10) !== date
    )
      throw invalid("invalid active date.");
    if (
      activeVersionIri !== `${core}${version}` &&
      activeVersionIri !== `${core}${version}/`
    )
      throw invalid("active path and version IRI disagree.");
    if (!/^sha256:[0-9a-f]{64}$/u.test(digest))
      throw invalid("invalid active SHA-256 digest.");
    return { relativePath, digest, activeVersionIri };
  } finally {
    store.free();
  }
}
