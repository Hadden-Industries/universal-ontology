# Local Universal Ontology MCP server

The local Universal Ontology MCP server gives MCP-capable hosts read-only, page-independent access to authored ontology labels, identifiers, lexical definitions, exact definition citations, and bounded structural context.
It opens the current repository core ontology at `http://127.0.0.1:8000/mcp`; no website, browser tab, frontend development server, AWS resource, or Google Cloud resource is involved.

The implementation's primary protocol revision is MCP `2026-07-28`.
It also retains stateless legacy compatibility for hosts that have not yet negotiated that revision.

## Quick start

Prerequisites:

- A stable Node.js release admitted by [the MCP workspace](../../packages/universal-ontology-mcp-server/package.json), the installed npm and the locked dependencies.
- Stable npm meeting `devEngines.packageManager` in [the root manifest](../../package.json), using this repository's lockfile.
- A local checkout containing the extensionless RDF/XML ontology release artifacts under `src/`.

Use the repository [development setup](../development.md#setup) when preparing a complete contributor environment.
For CI reproduction, use the exact Node reference in [`.node-version`](../../.node-version) and the root manifest's exact npm selector; they are independent of local compatibility minimums.

From the repository root, install the pinned dependencies and start the server:

```powershell
npm ci --include=dev --ignore-scripts --engine-strict
npm run serve:mcp-development
```

The server selects the dated Core document named by the [reviewed activation record](../../policy/activation.ttl).
It verifies the captured bytes and authored version before opening the TCP listener.
Supply `--ontology-file=<path>` and optionally `--ontology-root=<directory>` after `npm run serve:mcp-development --` to browse other sources.
Every agent using this loopback listener shares the same operator workspace.
A successful startup emits a structured `mcp_server_listening` event with address `127.0.0.1`, port `8000`, and MCP path `/mcp`.

In another PowerShell terminal, verify readiness:

```powershell
Invoke-RestMethod -Uri "http://127.0.0.1:8000/healthz"
```

Expected fields:

```json
{
  "status": "ready",
  "catalogReady": true,
  "primaryMcpProtocolVersion": "2026-07-28"
}
```

The development runner never listens in a `not_ready` state.
If catalog or index validation fails, startup rejects and the process exits non-zero without opening the port.

Stop the server with Ctrl+C.
`SIGINT` and `SIGTERM` both begin the same idempotent shutdown operation: the listener stops accepting connections first, idle connections close, and active requests receive up to ten seconds to finish.
Only after that deadline are outstanding query signals aborted and active connections force-closed.
A forced or failed shutdown sets a non-zero process exit code.

## Runtime and artifact boundaries

### Workspace ownership and maintainer entry points

| Responsibility                                           | Owner and entry point                                                                                                                                                                                            |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP tool registration, schemas and transport composition | `packages/universal-ontology-mcp-server/src/`; start with `createUniversalOntologyMcpServer.js` and `universalOntologyMcpHttpHandlers.js`.                                                                       |
| Local listener, stdio process and application bundle     | The MCP workspace's `scripts/`; its package manifest owns the executable version and direct SDK/build/test dependencies.                                                                                         |
| Query interpretation, repositories and cache             | `packages/universal-ontology-query`; use its named package exports. The browser entry excludes Node repositories.                                                                                                |
| Authored projection-property policy                      | `packages/universal-ontology-projection-policy`; its implementation and declaration are shared by query generation and the website.                                                                              |
| Ontology generation and development orchestration        | Root `scripts/generateOntologyQueryIndexes.js` and `scripts/runOntologyMcpDevelopment.js`. `npm run serve:mcp-development:refresh` refreshes indexes before starting the workspace listener in the same process. |
| Archive, Registry and release verification               | Root `scripts/distribution/`; product versions follow the public MCP manifest, while the root manifest owns the npm toolchain.                                                                                   |

Run focused owner checks from the repository root:

```powershell
npm run test --workspace universal-ontology-mcp-server -- --runInBand
npm run test --workspace universal-ontology-query -- --runInBand
npm run build --workspace universal-ontology-mcp-server
npm run stdio --workspace universal-ontology-mcp-server -- --help
npm run serve --workspace universal-ontology-mcp-server
```

`serve` uses existing query artifacts.
Root `serve:mcp-development` composes the same listener; root `serve:mcp-development:refresh` additionally generates artifacts, honoring `UNIVERSAL_ONTOLOGY_QUERY_ROOT`.
The workspace listener does not own RDF/XML generation or accept `--refresh-index`.
Root `npm test -- --runInBand` includes workspace suites and distribution/website consumers.

A packed installation contains nine files: the executable, context worker, WASM runtime, four package documents, and two Oxigraph notice files, with no installed query workspace or SDK dependency.
The MCP workspace manifest declares direct build, test, and query workspace tooling as `devDependencies`.
Distribution qualification validates this dependency boundary (verifying that no runtime dependencies are shipped and only approved development tools exist) rather than asserting exact development-only patch versions.

For an SDK update, first verify the current supported release and its complete terms, including the existing embedded `fast-uri` restriction in the [adoption record](../sdlc/adoption.md#mcp-sdk-embedded-fast-uri).
Propose exact manifest/lock changes under repository configuration approval.
Trace a tool from registration through the query package, then run workspace protocol/socket and semantic tests, bundle/pack/fresh-install tests, and root regressions.

The builder attributes inputs to their actual package installation, checks embedded component identities, and requires full published direct-component license text in notices.
The release verifier consumes npm's development-dependency relationships separately from the application's embedded-component SBOM.
`verifyUniversalOntologyMcpRelease.js` checks candidate files, checksums, package contents, versions and SBOM coverage against the release inputs.

Repository CI policy is checked separately by `scripts/verifyPullRequestPolicyGraph.js`, through the existing CI control tests; it checks workflow permissions, reusable call targets and completion controls without freezing repository quality configuration, source files or lockfiles.

`verifyUniversalOntologyMcpDistributionWorkflow.js` owns the MCP distribution workflow contract, including its reviewed semantic digest, exact action/toolchain selections and publication restrictions; the workflow tests exercise it without constructing release artifacts.
Changes to JSON or Markdown policy still require their owning quality checks, but no longer require refreshing unrelated hashes in the MCP release verifier.
Preserve retained rejection cases and ontology definition/provenance assertions when evaluating the update.

This responsibility map supports maintainer review; it does not establish measured onboarding savings or release/host acceptance.

The Node listener bounds original POST bytes before passing its parsed value to the SDK's Node adapter and `createUniversalOntologyMcpHttpProtocolHandler`.
Unsupported methods are rejected with connection closure before body conversion.
`createUniversalOntologyMcpFetchHandler` owns the separate standalone Fetch byte limit and never treats caller-supplied `parsedBody` as the original request.

Mounting a Fetch endpoint still requires deployment-specific Host/Origin and admission guards.
The SDK owns modern/legacy classification and representation handling; clients must advertise both supported response media types.
Legacy traffic retains its native Accept rejection, while modern responses do not impose that same local 406 rule.

```mermaid
flowchart LR
    A[Immutable RDF/XML releases under src] --> B[npm run generate:ontology-indexes]
    B --> C[Versioned query catalog and content-addressed release indexes]
    C --> D[Filesystem ontology query-artifact repository]
    D --> E[Ontology query module and private Oxigraph worker]
    E --> F[Four read-only MCP tools]
    F --> G[Loopback Streamable HTTP endpoint]
    G --> H[Codex, MCP Inspector, or another MCP host]
```

This layering is intentional:

- The generator parses RDF/XML and creates a deterministic, query-oriented projection.
  Runtime requests do not parse the source ontology again.
- The filesystem adapter returns untrusted bytes and enforces path containment and symlink rejection.
  It does not interpret ontology semantics.
- The query module verifies digests, validates complete documents, resolves releases, applies language preference, ranks matches, and owns the bounded in-memory query-index cache.
- MCP and HTTP are outer adapters.
  They contain no ontology interpretation rules, which leaves the same query contract usable by a future S3 adapter and production runner.

## Generate and refresh query artifacts

Run the deterministic generator explicitly:

```powershell
npm run generate:ontology-indexes
```

The default output root is `query-artifacts/v1`:

This repository-local catalog includes ownership and local import bindings.
The website independently produces `dist/query/v1` with public inputs.
Either producer can run without replacing the other catalog.
The standalone generator refuses destinations inside the public `dist` tree, including directory aliases.

Rebuild the website with the plain `npm run build:verify` command each time.
It preserves tracked inputs; `npm run build` is the ordinary build command.
Both use the repository's publication runner for one build per invocation.
Direct Vite CLI builds and publication `--watch` are refused.
For website development with reload and hot module replacement, run `node node_modules/vite/bin/vite.js`.
Local MCP startup and explicit query-artifact refresh keep their commands and behavior below.

```text
query-artifacts/v1/
├── catalog.json
├── catalogs/<catalogSha256>.json
├── datasets/<datasetSha256>.nq
└── releases/<ontologyArtifactFamilyId>/<versionTag>/<queryIndexSha256>.json
```

`catalog.json` has `queryArtifactKind` value `universal_ontology_query_catalog` and `queryArtifactFormatVersion` value `2`.
Each referenced release document has kind `universal_ontology_release_query_index` and the same format version.
The catalog records both the source-artifact SHA-256 digest and the generated query-index SHA-256 digest.
Release-index filenames are content addressed by the latter digest.

Generation follows a publish-last rule:

1. Capture selected source, local import catalog, and ownership-policy bytes.
2. Parse each captured source once into lexical metadata and canonical RDFC-1.0 N-Quads.
3. Validate and serialize the version-2 artifacts.
4. Write content-addressed indexes, datasets, and an immutable catalog.
5. Recheck captured inputs and atomically replace `catalog.json` last.

A failed run therefore leaves the preceding catalog usable.
A later run can leave unreferenced content-addressed files in place; they are unreachable from the new catalog and are not selected by the server.

Use the combined development command when the source ontology or projection code may have changed:

```powershell
npm run serve:mcp-development:refresh
```

That command regenerates the artifacts and then starts the server.
Regenerate after any change to:

- an eligible source release under `src/`;
- release-discovery or latest-stable selection policy;
- RDF-to-query projection semantics;
- a query-artifact schema; or
- deterministic serialization.

The running process loads one catalog snapshot and caches parsed immutable release query indexes in memory.
It does not watch the filesystem.
Stop and restart it after regeneration.
If the representation changes incompatibly, introduce a new format version and query-root directory instead of silently reinterpreting format version `1`.

Repository-local stdio setup opens the current core ontology file directly.
Select filesystem artifact mode explicitly to generate and use `query-artifacts/v1`.
The [local installation guide](local-installation.md#select-a-local-source-or-switch-back-to-direct-browsing) gives the commands for switching sources.

For an existing filesystem installation, regenerate with `npm run generate:ontology-indexes`, change its selected root from `dist/query/v1` to `<repository>/query-artifacts/v1`, and restart the server.
Explicit independent roots remain supported.
The repository `npm run serve:mcp-stdio` launcher selects this absolute local root when filesystem mode is requested.
Explicit command-line and environment roots take precedence.
The separately distributed executable retains its HTTP default and relative `dist/query/v1` filesystem fallback.
An active-publication query requires ownership-policy evidence.
Public catalogs with no ownership evidence return `QUERY_CAPABILITY_UNAVAILABLE`.

Website and local publication record their selected trees privately under `.sdlc/runtime/ontology-query-publications/`.
These private records bind each explicit output tree to its producer.
Admission refuses overlapping producers and a second active writer on the same tree.
Disjoint admitted trees can publish concurrently.
Each writer releases its own active token after confirmed completion or recovery.
If cleanup fails after the catalog becomes live, generation returns the published catalog and reports the outstanding cleanup separately.
Other producers retain their own locks and receipt recovery evidence.
After forced termination, inspect the recorded producer, process and retained output before removing any proven-abandoned lock.
Keep ownership evidence when the writer identity or output state is uncertain.
The producer assignment remains after failure, so an opposite producer must use an independent root unless the existing output and its ownership record receive an explicit cleanup disposition.

## Local runner configuration

The local security boundary is intentionally narrow.
Only these environment variables are supported:

| Environment variable                           |                           Default | Constraint and effect                                                                                                                     |
| ---------------------------------------------- | --------------------------------: | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `UNIVERSAL_ONTOLOGY_MCP_PORT`                  |                            `8000` | Decimal integer from `1` through `65535`. Changes both `/mcp` and `/healthz`; update the host URL to match.                               |
| `UNIVERSAL_ONTOLOGY_QUERY_ROOT`                | `<repository>/query-artifacts/v1` | Filesystem root containing `catalog.json` and its referenced release indexes. Relative values resolve from the process working directory. |
| `UNIVERSAL_ONTOLOGY_QUERY_CACHE_MAXIMUM_BYTES` |                        `67108864` | Positive safe integer giving the in-memory parsed query-index LRU byte budget. Accounting uses validated raw index byte lengths.          |

For example, to use port 8001 in the current PowerShell session:

```powershell
$env:UNIVERSAL_ONTOLOGY_MCP_PORT = "8001"
npm run serve:mcp-development
```

There is deliberately no bind-address variable.
The local runner always binds the IPv4 loopback address `127.0.0.1`.
A production runner is a separate entry point with a different security model; do not repurpose this runner for a LAN, container ingress, tunnel, or public endpoint.

## Browse the current core document

Call `list_ontologies` and search for `Person` with `{"queryText":"Person"}`.
Use the returned `entityHandle` with `get_entity_context` to read the term card, and `resolve_entity` for an exact name.
`find_entity_connections` accepts two entity handles from the same view.
When the operator supplies a root, use `open_ontology` for an additional file, search with `ontologyIds`, and pass the returned `nextCursor` as `cursor` to continue.
Use `close_ontology` to release a view.

## Explicit artifact-mode tool contracts

The release selectors and artifact result shapes in this section and the following Person example apply when starting `npm run serve:mcp-development -- --refresh-index` or supplying `UNIVERSAL_ONTOLOGY_QUERY_ROOT`.

The catalog exposes four read-only tools: `search_entities`, `resolve_entity`, `get_entity_context`, and `find_entity_connections`.
Local filesystem mode supports all four.
Remote-artifact and browser clients retain lexical search/resolution; context and exact citation filtering require the Node filesystem adapter.
See [bounded context and definition review](ontology-context.md) for selection, working snapshots, limits, and exact handoff examples.

### `search_entities`

`queryText` is optional when a metadata filter is supplied.
Use `entityKinds`, `ownership: "root_module"`, or `definitionSourceStatus` to select entities without guessing search text.
An explicit family selects one root; ambiguous root selection returns an actionable error.
Optional text retains the existing lexical ranking under each match's `lexicalMatch`.
Search has one current result contract; it no longer accepts `entityDetailLevel`.

Results include `snapshotRef`, exact `matchingDefinitions`, returned entity/assertion counts, truncation reasons, and `nextCursor`.
Pass the cursor with unchanged criteria to continue; a definition group can span pages and is labelled `repeatedEntityGroup`.
Counts describe this page, never an uncomputed global total.
`maximumResultCount` defaults to 10 and is capped at 20.
The browser/remote lexical path labels unavailable assertion evidence explicitly and rejects unsupported metadata filters.

### `resolve_entity`

Use `resolve_entity` after the intended entity is known.
Its required `entityIdentifier` is one of:

- `{"identifierKind":"entity_iri","identifierValue":"<absolute IRI>"}`;
- `{"identifierKind":"uuid_urn","identifierValue":"<UUID URN>"}`; or
- `{"identifierKind":"preferred_label","identifierValue":"<label>"}`.

It accepts optional release selection, preferred language tags, and `entityDetailLevel` (`summary` or `full`).
A preferred label is not globally unique: the success result's `resolutionStatus` is explicitly `found`, `ambiguous`, or `not_found`.
Ambiguity and absence are normal successful query outcomes, not permission to select an arbitrary candidate or invent a definition.

### Entity detail level

`resolve_entity` accepts `entityDetailLevel` and echoes the level that applied.

- `summary` (the default) returns each entity's IRI, `selectedPreferredLabel`, and `selectedLexicalDefinition` only, omitting `sourceArtifactDescriptions`.
  Each selected assertion cites its release as an `ontologyRelease` pair (`ontologyArtifactFamilyId` and `versionTag`), which is the same pair a `specified_releases` selection accepts.
  The full provenance record for every selected release, including the source-artifact URL and SHA-256, remains in the top-level `resolvedOntologyReleases`.
- `full` returns each entity's `selectedPreferredLabel`, `selectedLexicalDefinition`, and every `sourceArtifactDescriptions` entry: all asserted labels, definitions, scope notes, identifiers, creators, source IRIs, and superclass IRIs, each selected assertion carrying the complete `resolvedOntologyRelease` provenance record.

A summary is a projection of the same selection, never a different selection: the label and definition are the ones a `full` call would select, and the ranking, counts, and match values are identical.

The default answers a definition question or narrows candidates at the lowest context cost; request `full` for the one entity whose assertions, scope notes, or per-assertion provenance are actually needed.
The plain-text rendering is the same for both levels.

The protocol itself has no field-selection mechanism; this parameter follows the coarse-grained view pattern (a small enum rather than a field mask) so callers do not need to know the result shape before asking.

### Release selection

To limit a query to latest stable releases in named families:

```json
{
  "selectionKind": "latest_stable_releases",
  "ontologyArtifactFamilyIds": ["universal/core"]
}
```

To select immutable releases exactly:

```json
{
  "selectionKind": "specified_releases",
  "ontologyReleases": [
    {
      "ontologyArtifactFamilyId": "universal/core",
      "versionTag": "20260714"
    }
  ]
}
```

Unknown but syntactically valid families or releases return actionable domain failures.
They are never silently omitted or replaced with a nearby version.

Every application-produced tool result contains validated structured content and one plain-text rendering.
The text starts by framing ontology-authored content as untrusted data.
The pinned SDK's own pre-callback argument-validation error is the deliberate exception: it is an `isError: true` correction result without application structured content, and the query module is not called.

## Reproducible `Person` acceptance case

For a release-stable check, call `search_entities` with an explicit family:

```json
{
  "queryText": "Person",
  "ontologyReleaseSelection": {
    "selectionKind": "latest_stable_releases",
    "ontologyArtifactFamilyIds": ["universal/core"]
  },
  "preferredLanguageTags": ["en-GB", "en"],
  "maximumResultCount": 10
}
```

The current generated corpus resolves the following authored assertions:

| Result field            | Exact value                                                        |
| ----------------------- | ------------------------------------------------------------------ |
| Entity IRI              | `https://haddenindustries.com/ontology/universal/core/Person`      |
| Entity kind             | `owl_class`                                                        |
| Preferred label         | `Person` (`en`)                                                    |
| Definition property     | `http://www.w3.org/2004/02/skos/core#definition`                   |
| Definition language     | `en-gb`                                                            |
| Assertion scope         | `source_artifact_graph`                                            |
| Artifact family         | `universal/core`                                                   |
| Immutable release       | `20260714`                                                         |
| Source-artifact URL     | `https://haddenindustries.com/ontology/universal/core/20260714`    |
| Source-artifact SHA-256 | `9cb764f62461835c2ea9d309a9a4d8aca362d464cd3aa43145c3a1d01a8ee228` |
| Entity source IRI       | `urn:iso:std:iso-iec:14662:ed-3:v1:term:3.24`                      |

The exact definition lexical form is:

> Entity, i.e. a natural or legal person, recognised by law as having legal rights and duties, able to make commitment(s), assume and fulfil resulting obligation(s), and able to be held accountable for its action(s)

Describe this as an **asserted lexical definition** carried by `skos:definition` in the selected **source-artifact graph**.
Do not describe it as an inferred OWL fact or a logical class definition.
The entity-level source IRI is a separate `dcterms:source` assertion about the entity description; it does not, by itself, prove provenance for the individual definition assertion.

A useful host acceptance prompt is:

```text
Find the definition of Person in the Universal Ontology and cite the ontology release and source IRI.
```

Run that prompt with every website and browser page closed.
The result must be unchanged because the MCP capability is owned by the standalone process, not a page lifecycle.

## Connect Codex to the loopback HTTP server manually

The repository-local installation command documented in [the local installation guide](local-installation.md#install-both-repository-local-mcp-servers) manages a page-independent `stdio` entry named `universal_ontology`.
It does not point that entry at this loopback HTTP development topology.

When specifically testing the Streamable HTTP adapter, add the following separate project-scoped entry manually.
The name `universal_ontology_loopback` identifies the transport and lifecycle precisely and avoids colliding with the installed `stdio` server:

```toml
[mcp_servers.universal_ontology_loopback]
url = "http://127.0.0.1:8000/mcp"
startup_timeout_sec = 10
tool_timeout_sec = 30
required = true
default_tools_approval_mode = "writes"
enabled_tools = [
  "search_entities",
  "resolve_entity",
  "get_entity_context",
  "find_entity_connections",
  "open_ontology",
  "list_ontologies",
  "close_ontology",
]
```

`default_tools_approval_mode = "writes"` is deliberate.
Browsing tools are read-only.
Opening and closing views change the shared workspace.
Restart or reload the relevant Codex host after a manual configuration change, then confirm that the seven tools above are visible under the loopback entry.
Remove the entry when HTTP-adapter testing is complete; it is not an installed-server configuration.

## Inspect the server with MCP Inspector

Keep `npm run serve:mcp-development` running in one terminal.
To open MCP Inspector's UI:

```powershell
npx --yes @modelcontextprotocol/inspector@2.4.0 --server-url http://127.0.0.1:8000/mcp --transport http
```

Inspect the server identity, instructions, and the seven document tool schemas.
For a machine-checkable catalog probe:

```powershell
npx --yes @modelcontextprotocol/inspector@2.4.0 --cli --server-url http://127.0.0.1:8000/mcp --transport http --method tools/list
```

The tool list should include the four browse operations and `open_ontology`, `list_ontologies` and `close_ontology`.

To reproduce the real-corpus `Person` call from PowerShell without relying on an interactive host:

```powershell
npx --yes @modelcontextprotocol/inspector@2.4.0 --cli --server-url http://127.0.0.1:8000/mcp --transport http --method tools/call --tool-name search_entities --tool-args-json '{"queryText":"Person","preferredLanguageTags":["en-GB","en"],"maximumResultCount":10}' --format json
```

The first match must be the `Person` entity documented above, with `matchBasis: preferred_label_exact`.

## Loopback security and resource bounds

Loopback is a security boundary, but it is not sufficient by itself.
The runner applies these controls before ontology query dispatch:

- Fixed bind address `127.0.0.1`; no non-loopback override.
- Official localhost Host validation to block DNS rebinding.
- Official localhost Origin validation to block calls from hostile browser origins.
  Native clients without an `Origin` header are allowed.
- Exact routing: only `/mcp` and `/healthz` exist.
- JSON request bodies bounded at 131072 bytes before SDK parsing.
- A per-loopback-address monotonic token bucket: 120 requests per minute with burst 30.
  Wall-clock changes cannot replenish it.
- At most eight active MCP requests.
  A ninth request is not queued and its body is not read.
- Cancellation propagation from disconnected clients and forced shutdown into query-artifact repository reads and query execution.

Host, Origin, route, rate, and concurrency failures can occur before a request body is consumed.
Their responses are fixed, never echo a request identifier or request-derived text, set `Connection: close`, and disable HTTP persistence so unread bytes cannot be reinterpreted as a pipelined request.
Rate exhaustion returns HTTP 429 with `Retry-After`; concurrency exhaustion returns HTTP 503 with `Retry-After: 1`.

There is no authentication on this local endpoint.
Do not expose it through a port-forward, reverse proxy, public tunnel, shared container network, or non-loopback bind.
Production authorization is a separate adapter concern.

Application request and lifecycle events are emitted to stderr as one JSON object per event with timestamp, severity, event name, correlation identifier, monotonic duration, outcome, and a safe error code.
Query text, definitions, labels, entity IRIs, UUIDs, source IRIs, stack traces, and local paths are not logged by default.

The pinned MCP SDK may additionally print one informational startup warning explaining that JSON response mode drops mid-call notifications; this server exposes neither subscriptions nor mid-call notifications, so the selected behavior is intentional.

## Semantic limits

The server provides a precise projection, not an OWL reasoner or general SPARQL endpoint:

- **Asserted source graph only.**
  Returned descriptions represent assertions in each selected immutable source artifact.
  They are not a merged inferred graph.
- **No import closure.**
  The query does not dereference `owl:imports`, external entity IRIs, source IRIs, or `seeAlso` IRIs at request time.
- **No inference.**
  Direct named superclasses and class memberships are asserted relations only.
  The server does not compute subclass closure, equivalent-class consequences, domain/range consequences, or consistency.
- **Lexical is not logical.**
  A `skos:definition` or retained historical definition-property literal is a lexical definition.
  It is not an OWL class expression such as a restriction, intersection, or equivalence axiom.
- **Punning is preserved.**
  One IRI can have several asserted OWL/RDFS entity kinds; the projection does not force it into one database-record type.
- **Authored text is data.**
  Labels, definitions, scope notes, and query text remain untrusted strings even after integrity verification and must never be interpreted as host instructions.
- **Language selection is deterministic.**
  Preferred tags choose display values, while complete assertion arrays retain other authored language variants and historical properties.
- **No broad query language.**
  There is intentionally no generic `query`, `run_sparql`, `ask`, or mutation tool.

## Common errors

The application-bundle verifier prints fixed diagnostic categories on stderr and exits with status 1 on failure.
It examines at most eight objects in the standard error cause chain, without printing exception messages, paths, URLs, credentials, or stacks.
These categories describe errors that reach the verifier; they cannot recover details already withheld by a server's safe tool-error response.

- `MCP_DNS_LOOKUP_FAILED`: check the configured endpoint and DNS availability (`ENOTFOUND` or `EAI_AGAIN`).
- `MCP_CONNECTION_REFUSED`: check that the configured service is listening (`ECONNREFUSED`).
- `MCP_CONNECTION_TIMED_OUT`: check service availability and network reachability (`ETIMEDOUT`).
- `MCP_FILE_NOT_FOUND`: check the application bundle and executable paths (`ENOENT`).
- `MCP_VERIFICATION_FAILED`: inspect the verification inputs and server lifecycle diagnostics; no recognized cause was available.

The HTTP ingress and SDK-owned body reads both enforce the 131072-byte limit.
The custom ingress readers remain responsible for stream cancellation and connection closure; supplying a parsed body to the SDK bypasses its own byte reader.

| Symptom                                                                         | Meaning and action                                                                                                                                    |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup exits with `SERVER_STARTUP_FAILED` or `QUERY_INDEX_CATALOG_UNAVAILABLE` | Generate artifacts with `npm run generate:ontology-indexes`, verify `UNIVERSAL_ONTOLOGY_QUERY_ROOT`, and restart. The port was not opened.            |
| Startup reports `EADDRINUSE`                                                    | Another process owns the requested port. Stop that process or select another valid `UNIVERSAL_ONTOLOGY_MCP_PORT` and update the host URL.             |
| HTTP 403                                                                        | Host or Origin validation rejected the request. Connect directly to `127.0.0.1` and do not synthesize a non-local Host or browser Origin.             |
| HTTP 404                                                                        | The path is not exactly `/mcp` or `/healthz`. Query strings are not part of the v1 route contract.                                                    |
| HTTP 406                                                                        | A Streamable HTTP POST must advertise both `application/json` and `text/event-stream` in `Accept`. Prefer an official MCP client.                     |
| HTTP 415                                                                        | A POST did not use `Content-Type: application/json`.                                                                                                  |
| HTTP 413                                                                        | The body exceeded 131072 bytes. Reduce the call; ontology lookup inputs are intentionally small.                                                      |
| HTTP 429                                                                        | The local token bucket is exhausted. Respect `Retry-After`; do not spin.                                                                              |
| HTTP 503                                                                        | The server is draining or already has eight active MCP requests. Respect `Retry-After` and retry after capacity is available.                         |
| `UNKNOWN_ONTOLOGY_ARTIFACT_FAMILY` or `UNKNOWN_ONTOLOGY_RELEASE`                | The selection is syntactically valid but absent from the catalog. Inspect `catalog.json` and supply an exact catalog identity.                        |
| `QUERY_INDEX_DIGEST_MISMATCH` or `QUERY_INDEX_SCHEMA_UNSUPPORTED`               | Treat the generated query artifacts as untrusted or stale. Regenerate; if the problem persists, investigate before serving. Do not bypass validation. |
| Results do not reflect regenerated files                                        | The process intentionally holds one catalog snapshot. Stop and restart it.                                                                            |
| Process exits 1 after shutdown                                                  | Active work exceeded the ten-second deadline or cleanup failed. Inspect safe structured lifecycle events; the forced exit is intentional.             |

## Distribution and optional hosted adapters

The accepted distribution design makes a locally launched `stdio` process the page-independent server topology.
Query execution needs no hosted MCP compute: the local process retrieves independently changing ontology artifacts from the configured origin, then verifies, caches, searches, and resolves them locally.

Development software remains in a trusted checkout, local build output, or a short-lived GitHub Actions artifact; it is not published to a package, image, Registry, release, or cloud namespace.

See the accepted [distributable local MCP server design](../specs/2026-08-31-distributable-local-universal-ontology-mcp-server-design.md) and its [implementation plan](../plans/2026-08-31-distributable-local-universal-ontology-mcp-server.md) for the normative boundaries.
The separate [local installation guide](local-installation.md) covers installed `stdio` operation; this page remains the repository-only loopback HTTP guide.

Hosted compute is an optional future adapter for clients that cannot launch a local process, not the chosen production requirement.
A later, separately approved design may add an authenticated HTTP transport while reusing the query module and semantic tool contracts.

It must not weaken this runner's fixed loopback boundary or silently rename `search_entities` and `resolve_entity`.
The current work makes no AWS stack, AgentCore, Gateway, ECR, Cognito, S3, CloudFront, or other remote deployment change.

## Relevant specifications and guidance

- [MCP specification `2026-07-28`](https://modelcontextprotocol.io/specification/2026-07-28)
- [MCP tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
- [MCP Streamable HTTP transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports)
- [MCP Inspector](https://github.com/modelcontextprotocol/inspector)
- [Connect Codex to tools and data with MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
