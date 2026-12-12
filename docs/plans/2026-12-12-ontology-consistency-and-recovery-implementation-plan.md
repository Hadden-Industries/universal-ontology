# Ontology consistency and recovery implementation plan

**Product decisions settled · 12 December 2026 · HISEW R2 proposed**

A person should be able to select an ontology, find an entity and follow its evidence without changing the meaning of the answer.
A maintainer should be able to tell which bytes passed policy, which requests survived cancellation and which files became live.
This plan covers all thirteen Brooks architecture audit findings in Universal Ontology.
It records the design and proof required before delivery.
No implementation, baseline acceptance, configuration edit, installation, external review, release or publication is authorized by this document.

## Start here

The first product demonstration is a search and resolution against a retained Core release while the discovery catalog changes.
The first integration demonstration is a website build followed by the documented active Core search in the local filesystem server, then the reverse order.
The audit generated both catalog variants in memory and exercised real readers.
Running the complete producers in both orders is still required.

The implementing coordinator owns integration across the three npm workspaces, Python, the site producer and CI.
Max owns product semantics, the exact R2 baseline, release disposition and any configuration approval under [repository instructions](../../AGENTS.md).
The policy maintainer owns the reviewed activation facts and the SHACL requirements.
The website and MCP maintainers own their final consumers and observations.
One person may perform several maintenance roles.
Independent verification still needs a separate judgment from the implementation.

### Decisions after review

On 12 December 2026 Max accepted both recommendations in the first review round of draft `fd596d4`.
Question 1 settled D1 and question 2 settled D3.
D2 follows the current-document contract in both MCP guides.
No further product choices are open.
Carry these decisions into the implementation baseline.

| Decision                         | Required behavior                                                                                                                                                                                | Trade-off                                                                                                                                                     | Delivery                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| D1. Catalog destinations         | Keep the website at `dist/query/v1`. Give enriched filesystem MCP artifacts a separate local default outside the public tree. Share one v2 format and identical index bytes for common releases. | Filesystem users regenerate and update their selected root. The website keeps its present data scope and build prerequisites.                                 | SLICE-009 and the filesystem portion of SLICE-010 |
| D2. Repository Core              | Follow the reviewed active Core record at setup and repository development startup. Materialize the dated path in host documents.                                                                | Installed hosts keep that selection until authorized setup and reload.                                                                                        | Direct-document portion of SLICE-010              |
| D3. Direct-document cancellation | Settle the cancelled caller immediately. Preserve its view and other requests while an executing read finishes under its original 15-second deadline. Discard its result.                        | Siblings may wait for the remaining time. Queued cancellation affects only that request. Hard timeout, crash or shutdown ends the affected worker's lifetime. | SLICE-011                                         |

The design keeps the public site URL, direct-document default mode, artifact v2 format, existing query and MCP tool names, historical source bytes, direct-file authority and qualification purposes.
Implementation order, private helper names and exact factoring within a seam are engineering decisions.
No work depends on a new feature flag, public service, dependency, persistent environment setting or custom orchestration engine.

### Route and authority

The task is to plan remediation of the 12 December audit.
The proposed delivery is R2 because users consume versioned artifacts, concurrent requests, persistent host files and cross-system checks.
The website and local artifact collision and historical label loss are reproducible under ordinary use.
A catalog replacement or cancellation is less frequent and easy to miss in a single-request test.
A mistaken installation outcome or incomplete qualification has a wider recovery cost.
No live corruption, failed deployment or R3 organizational trigger was established.
Re-route if the owners identify a regulated use, a formal separation-of-duties requirement or higher consequences.

This is a methodology-only handoff.
The planning source is `software-engineering-workflow` at `6ecc6a724b7da051ef1ccbc1bd3edf5d5ec9cc8f`, especially `skills/hadden-industries-plan-software-change/SKILL.md`, the adjacent routing, quality-scenario, traceability, implementation and release skills, and `method/` guidance on principles, risk, progression, architecture, resources, software selection and verification.
The plan applies that checkout's methodology.
It supplies no evidence of an engine execution or an accepted snapshot.

Before the first implementation edit, reconcile the branch, starting diff, active execution ownership and authority.
Compare affected contracts against the revision below.
Retain the exact approved requirements and plan revision with the owner's decisions and use the applicable HISEW execution path.
Record the actual base, literal accepted paths, focused check identities and dependencies at that time.
A draft commit alone cannot satisfy acceptance.
If engine-managed, use the installed runtime's current applicability, snapshot, route, implementation-arrangement and verification procedures.
Bind native check names from its actual inventory.
The proof labels below describe outcomes, not engine receipts.

## Evidence and requirements

### Observed starting point

The reference is `chore/tooling-and-external-ontology-updates` at `9b0399a45a46d9fcd9fa87bb94df15a1c2e0b96b` with existing `package.json` and `package-lock.json` edits selecting Markdown Quality 4.0.1.
Preserve them independently.
The audit used Node 26.15.0 and repository Python 3.15.2.
The checked-in Node reference was 26.14.0.
Reproduce on the selected implementation toolchain before relying on runtime-dependent results.

- The scan covered 277 first-party JavaScript files, 32 production Python modules and 164 release documents.
  There were 302 non-test JavaScript import edges with no resolved cycle and one explicit Python cycle.
  Three worker launch sites and process boundaries require separate tracing.
- Of 520,884 parsed quads, 231 were imports.
  All 110 internal publication-path targets existed.
  That establishes route availability only.
  Some historical ISO version IRIs differ from their served document addresses.
- All five activated files matched their recorded SHA-256 and authored version IRIs.
  The in-memory pySHACL run targeted 1,951 entities with zero violations and 191 warnings.
  All five change comparisons were unavailable for that purpose.
  This was neither a two-engine qualification nor a publication receipt.
- Forty-six focused JavaScript tests and 23 Python tests passed alongside the counterexamples below.
  Jest reported a duplicate package name in ignored skill snapshots.
  The prior checks did not include full qualification, Jena parity, native UML consumers, distribution assembly or deployment.
- The Brooks score is diagnostic.
  Restoring a score, flattening directories, reducing line counts and making tests agree with current output are outside acceptance.

The following current authorities take precedence over older design descriptions where they differ.
Keep the [development and publication guide](../development.md), [MCP development contract](../mcp/local-development.md), [installation guide](../mcp/local-installation.md), [context contract](../mcp/ontology-context.md), [activation record](../../policy/activation.ttl) and the [editing-policy requirements](../specs/2026-09-09-shacl-policy-source-of-truth-dossier.md) together.
The [direct-document plan](2026-11-13-direct-ontology-file-mcp-browsing.md) supersedes artifact-first assumptions for local document browsing.
The [artifact context plan](2026-09-23-mcp-ontology-context.md) still explains explicit graph selections and pinned evidence.
Keep [full ontology publication](2026-10-05-generated-full-ontology-publication.md), [UML recovery](../uml/README.md) and [Linux website ownership](2026-12-03-linux-website-build-consolidation-implementation-plan.md) intact.
Historical plans remain unchanged.

### Outcomes and cost of inaction

| Concern and observed driver                                                                         | Target and beneficiary                                                                                                                 | Evidence, trade-off and review                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MOT-001. A reader can get different answers after a build, restart or second call.                  | OUT-001. Every supported query route honors its declared source, selection and historical interpretation.                              | MCP maintainer compares identifiers, assertions and failures for the same inputs before each candidate and during the first authorized use. Extra storage or capture work must buy isolation. Distinguish a changed source from a changed interpretation. |
| MOT-002. A policy editor can receive a successful diagnostic with an affected survivor missing.     | OUT-002. All required identities and affected survivors reach the intended checks, with no change to unrelated historical obligations. | Policy maintainer checks exact positive and negative focus sets at qualification and at the next activation. A changed policy or authority snapshot needs a fresh expectation.                                                                            |
| MOT-003. Operators cannot infer which work survived from a generic cancellation or cleanup failure. | OUT-003. Each admitted request and file transaction has a verifiable outcome and a bounded recovery path.                              | Runtime and installer maintainers compare lifecycle events, client replies and actual files on each supported platform before handoff and at first use. Protect other callers and preserve recovery material even when cleanup costs more.                |
| MOT-004. Green jobs can omit the only test of a language boundary.                                  | OUT-004. The affected check runs at the correct revision, while unrelated edits retain their existing narrow paths.                    | CI maintainer compares the planned and executed jobs on representative PR, main and full routes at integration. Wider tests consume runner time, so preserve existing family ownership and measure the incremental work.                                  |

These are proposed outcomes inferred from the audit and existing contracts.
The causal hypothesis is that making the authoritative decision once per valid lifetime and enforcing it at each consumer removes these discrepancies.
Leaving the code unchanged keeps current deployment and runtime costs, along with the reproduced ambiguous results and unprotected transitions.
Review again when a new consumer, publication route or input representation changes that balance.

### Traceability and acceptance

Finding numbers follow the audit.
The same numeric suffix connects a requirement, its accepted-result proposal, quality scenario and design decision.
The slice descriptions define the corresponding QA and DEC entries.
The decisions above govern the affected criteria.
Formal R2 baseline acceptance remains separate.

| Audit | Requirement and acceptance criterion                                                                                                                                                                                      | Outcome          | Decision and scenario | Delivery  |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | --------------------- | --------- |
| F01   | REQ-001. Isolate public and local catalogs. AC-001. Either build order preserves both roots, shared index bytes, local active search, ownership and imports, and browser resolution.                                      | OUT-001          | DEC-001, QA-001       | SLICE-009 |
| F02   | REQ-002. One session owns current discovery. AC-002. All unpinned calls agree until closure, explicit historical lookups stay pinned and every operation refuses after closure.                                           | OUT-001          | DEC-002, QA-002       | SLICE-006 |
| F03   | REQ-003. Validate all requested release references. AC-003. Mixed invalid selections fail before index loading, independently of operation and input order.                                                               | OUT-001          | DEC-003, QA-003       | SLICE-007 |
| F04   | REQ-004. Preserve authoritative historical labels. AC-004. The same assertion and provenance remain available from resolution and context, with intentional display differences preserved.                                | OUT-001          | DEC-004, QA-004       | SLICE-008 |
| F05   | REQ-005. Include surviving cross-module referrers. AC-005. Scoped checks retain applicable findings for affected owners, exclude unrelated historical defects and cannot qualify activation.                              | OUT-002          | DEC-005, QA-005       | SLICE-004 |
| F06   | REQ-006. Validate active identities and owned pins. AC-006. Incomplete, contradictory and unversioned owned references fail before qualification. Distinct foreign namespaces remain distinct.                            | OUT-002          | DEC-006, QA-006       | SLICE-003 |
| F07   | REQ-007. Rewrite imports according to RDF meaning. AC-007. All eligible targets change together and all unrelated bytes survive unchanged.                                                                                | OUT-002          | DEC-007, QA-007       | SLICE-005 |
| F08   | REQ-008. Isolate direct queries and settle termination. AC-008. Cancellation immediately releases the caller, preserves the view and siblings during bounded draining, and permits normal awaited close after settlement. | OUT-003          | DEC-008, QA-008       | SLICE-011 |
| F09   | REQ-009. Select cross-language assurance. AC-009. Each changed producer or data contract selects its actual consuming checks and retains gate enforcement.                                                                | OUT-004          | DEC-009, QA-009       | SLICE-001 |
| F10   | REQ-010. Preserve the installation outcome. AC-010. Every safe cleanup is attempted, the original disposition survives cleanup errors and recovery copies are retained.                                                   | OUT-003          | DEC-010, QA-010       | SLICE-012 |
| F11   | REQ-011. Classify ownership independently. AC-011. Remove the context and change-classifier cycle while preserving exact change facts.                                                                                    | OUT-002          | DEC-011, QA-011       | SLICE-002 |
| F12   | REQ-012. Read ownership without the validation and rendering stack. AC-012. The real Node bridge still returns the exact inventory and detects source drift.                                                              | OUT-001, OUT-004 | DEC-012, QA-012       | SLICE-002 |
| F13   | REQ-013. Use one reviewed repository Core selection. AC-013. Setup, development, host projections and documentation agree, and explicit source choices win.                                                               | OUT-001, OUT-003 | DEC-013, QA-013       | SLICE-010 |

## Engineering decisions and proof boundaries

Use the smallest existing mechanism that can deliver the required result.
The current three workspace boundaries remain useful.
The query workspace owns selection and immutable reads, the projection workspace owns historical meaning, and the MCP workspace owns transport and process lifetime.
The root composes production, installation and publication.
Python supplies trusted validation facts.
SHACL owns the editing obligations, applicability and severity.

| Knowledge or operation           | Existing supported supply and residual work                                                                                                                                                                                                                                                     | Contract that exposes a bad fit                                                                                            |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Artifact identity and reuse      | Use the query package's canonical serialization, catalog parser, Zod schemas, digest checks, waiters and filesystem content addresses. Compose the session above those operations.                                                                                                              | A second unpinned read changes an answer, a restarted pinned read falls forward, or invalid bytes reach the cache.         |
| Historical roles                 | Reuse `resolveApplicableOntologyProjectionPropertyIris`, `resolveOntologyProjectionProperties` and `resolveLegacySourceInterpretations` from the [projection package](../../packages/universal-ontology-projection-policy/src/index.js). Compose role sets once per trusted series and version. | A non-UO filename selects UO history, or a display choice suppresses an original assertion.                                |
| Active identity and change facts | Use RDFLib graphs, existing exact snapshot reads, rooted closures, native isomorphism and the reviewed registry. Retain independent pySHACL and Jena judgments.                                                                                                                                 | Incoming references mark a target changed, invalid ownership passes, or independent engines receive different inputs.      |
| XML and RDF                      | Reuse the repository's namespace-aware catalog parser capability and RDF/XML quad parser. DOM serialization can change unrelated bytes. A generic XML parser alone cannot decide UO alias targets.                                                                                              | Mixed prefixes, base resolution or Unicode produce a partial rewrite, or re-parsing changes unrelated assertions.          |
| Concurrency and recovery         | Reuse native Node worker lifecycle, cancellation and existing waiter ownership. Reuse Python's existing per-platform activation primitives, preconditions and backup checks.                                                                                                                    | A cancelled sibling, an unsettled close, a second publication on retry or a lost backup disproves the design.              |
| CI selection                     | Keep the current selector, Git comparisons, family runners and final gate. Register missing relationships with those owners.                                                                                                                                                                    | An isolated producer change bypasses its real consumer, or an unrelated documentation edit starts additional product work. |

**Reuse and rights.**
The 12 December checkout and installation agree on `@rubensworks/saxes` 6.0.1 (ISC), `@xmldom/xmldom` 0.9.12 (MIT), `rdfxml-streaming-parser` 3.3.0 (MIT), `zod` 4.6.7 (MIT), `oxigraph` 0.5.13 (MIT or Apache-2.0) and `owlapi` 0.1.0 (AGPL-3.0-only per installed manifest).
The runtime declarations include RDFLib 7.6.0 and pySHACL 0.40.2.
These observations identify the existing supply, without establishing current upstream versions or clearance for new distribution.
Keep build-only dependencies out of browser exports, preserve package notices and independent release verification, and leave the existing deployment and licensing boundaries intact.
No new parser, scheduler product, policy service, cache database or dependency is selected.
For a materially different operation, including an alternate source-span provider if SLICE-005 fails, follow REU-01, VER-01 and LIC-01 before design commitment.
Compare current supported packages, native APIs and extension points against the actual requirements, verify current stable or applicable LTS versions, consumer validation, rights, integration and failure behavior, and record any residual local gap.
Hold just that choice if evidence is missing.

**Deliberate separation.**
A website URL, local document path, ontology IRI, version IRI, artifact digest and process-local view ID have different meanings.
Avoid a universal identity string.
One current rule may have Python and JavaScript projections where deployment requires it.
Derive them from one owner or prove conformance with independent vectors.
Do not copy production selector logic into the oracle.
Use domain names that distinguish active, latest dated, explicitly selected, working and dependency-only documents.
Keep existing protocol identifiers.
No shim override is recorded.

### How to execute the slices

Each scenario specifies a stimulus, environment, consumer, required response, negative control and proof.
P0 denotes a demonstrated functional or recovery problem.
P1 denotes a protection or maintenance gap.
Both are required for completion.
There is no score target.
The maintainer named by the outcome accepts the evidence with Max.
Observe the same result in the first applicable authorized candidate trial.
Count work for performance-sensitive paths.
A lower operation count establishes a mechanism change only.
A latency, memory or throughput claim needs measurements on the relevant runtime and corpus.

Use test-first repairs against the real failing consumer.
Establish preservation assertions before structural changes.
Record the initial failure, intentional difference and passing evidence for each behavior.
Mock external timing, transport, permission failures and native fault points where necessary.
Keep real parsers, schema validators, graph semantics, serializers, production entry points and final consumers in the proof.
Paths below are current owners or predictions.
New tests described below are proposed cases in the named suites.
Private helper boundaries may change without changing acceptance.
Bare query and MCP module names below refer to the respective workspace's `src` directory.
The local HTTP launcher belongs to `packages/universal-ontology-mcp-server/scripts`.
Bare query and transport test names refer to the corresponding workspace's `tests` directory.

| Slice     | Depends on                                           | First observable result                                                                          |
| --------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| SLICE-001 | None                                                 | A single bridge edit selects the test that runs its Python subprocess.                           |
| SLICE-002 | None                                                 | A clean interpreter reads ownership without loading validation or rendering.                     |
| SLICE-003 | SLICE-002                                            | Inconsistent module identities are refused at the registry and qualification boundaries.         |
| SLICE-004 | SLICE-002                                            | A cross-module deletion changes the scoped report's actual focus set.                            |
| SLICE-005 | None                                                 | A mixed-prefix RDF/XML document produces a completely rewritten unstable alias.                  |
| SLICE-006 | None                                                 | A running server remains on one current catalog through regeneration.                            |
| SLICE-007 | SLICE-006                                            | Search and resolution reject the same invalid references.                                        |
| SLICE-008 | SLICE-006                                            | The historical BeiDou label reaches the context answer.                                          |
| SLICE-009 | SLICE-003, SLICE-007                                 | Each producer leaves the other catalog unchanged in either build order.                          |
| SLICE-010 | SLICE-003, then SLICE-009 for filesystem integration | The documented repository default and installed launch arguments agree.                          |
| SLICE-011 | None                                                 | A cancelled read retains its view, a live sibling completes and an idle process can await close. |
| SLICE-012 | None                                                 | A cleanup refusal leaves an accurate installation outcome.                                       |

Start with SLICE-006 and SLICE-001.
The policy path, alias work, direct worker and transaction work can progress independently where the owners and inputs are disjoint.
Serialize changes to the Node query factory and integration fixtures across SLICE-006, SLICE-007 and SLICE-008.
Serialize shared Python context edits across SLICE-003 and SLICE-004.
The coordinator integrates setup changes across SLICE-009, SLICE-010 and SLICE-012 and rechecks CI mappings after every new dependency.
SLICE-001 coverage is due before relying on changed-path CI for any affected slice.
Do not start parallel writes based only on different filenames.

## Vertical delivery

### SLICE-001 — Run the tests that consume each changed input

**F09 · REQ-009 · AC-009 · DEC-009 · QA-009 · P1**

The [PR selector](../../scripts/selectPullRequestChecks.js) knows the Node full-build verifier affects Python tests, as repaired by `9b0399a`.
The ownership bridge, catalog and activation inputs do not all select their corresponding Python suites.
An ontology job running `test_*polic*.py` and named modules does not cover the omitted suites.
The [Python runner](../../scripts/runTestsInParallel.py) assigns fourteen modules to Python-only and all others to Node-backed by default.
Discovery currently finds nineteen modules, so the three explicitly named Node-backed files are not the complete effective set.

**Decision.**
Extend the existing Python test input map for `scripts/build/readOntologyOwnershipInventory.js`, `policy/activation.ttl`, the four maintained `catalog-v001.xml` paths, their owned working and dated import sources and relevant local targets.
Trace `core`, `extended`, `reference-data`, `iso-31073`, `iso-iec11179-3`, `src/universal`, `src/iso`, `src/iso-iec` and `src/external` through [catalog verification](../../tests/test_import_catalogs.py).
Include the actual bridge entry and its Python imports through [the real bridge test](../../tests/test_ontology_ownership_inventory.py).
Keep the unknown-module fallback.
Prefer the existing conservative Python selection for material source edits.
A more selective route is permitted only with equivalent observed coverage.
Keep the revision check, package switch and Node evidence reuse rules intact.

**Proof.**
Extend `tests/pr-check-scopes.test.js`, `tests/pr-check-results.test.js` and `tests/test_run_tests_in_parallel.py`.
Use disposable real Git comparisons for isolated changes, mixed changes, deletion, rename and unknown inputs.
Assert the plan, selected native inventory and actual executed module, including the Node-backed bridge on Linux and Windows.
Exercise a missing catalog entry that exists nowhere in the file, a stale entry and a broken bridge from an unrelated working directory.
A check that simply opens every remaining entry cannot prove completeness.
Prove a Markdown-only edit keeps its existing checks and a known Python-only test edit keeps its narrow owner.
Exercise the [development workflow](../../.github/workflows/development-checks.yml), [ontology workflow](../../.github/workflows/ontology-validation.yml) and [aggregate](../../scripts/evaluatePullRequestChecks.js) without changing workflow structure.
A failed, missing or wrong-revision result must block admission.

**Recovery.**
If the mapping cannot prove coverage, run the affected families in full under existing authority and hold narrow admission.
Record the incremental jobs and time before considering optimization.
Avoid a second selector or a generated dependency service.

### SLICE-002 — Read ownership independently and remove the Python cycle

**F11, F12 · REQ-011/012 · AC-011/012 · DEC-011/012 · QA-011/012 · P1**

[Context](../../scripts/ontology_policy/context.py) imports change classification inside graph assembly.
[Changes](../../scripts/ontology_policy/changes.py) imports `owned_subjects` from context.
Importing the module registry executes [package exports](../../scripts/ontology_policy/__init__.py), validation, reports and documentation rendering.
The [Node bridge](../../scripts/build/readOntologyOwnershipInventory.js) only needs registry facts.

**Decision.**
Keep subject ownership with the source model, below context assembly and classification.
Prefer an existing low-level policy module if coherent.
Both callers use the same operation.
Place the canonical generated-document path alongside shared policy coordinates in `scripts/ontology_policy/namespaces.py`.
Let `reports.py` and `rendering.py` consume it independently.
Minimize initializer work.
Inventory callers of package-level exports and migrate internal imports together.
Preserve required public imports through a deliberate package API where still supported.
Do not use a deferred circular import as the fix.

The bridge currently hashes `activation.ttl` and `modules.py`.
If the projection gains a materially independent input, bind that input to generation and recheck it before publication.
Avoid invalidating catalog identities for unrelated report or rendering edits.

**Proof.**
In fresh repository interpreters import registry, classifier and context in both orders.
Assert no context/classifier cycle including local imports.
A registry-only import must not load pySHACL, validation, reports or documentation rendering.
Keep the pre-install `--plan` path independent of the SHACL stack.
Use `tests/test_ontology_ownership_inventory.py`, `tests/test_ontology_entity_changes.py`, `tests/test_ontology_policy_reports.py` and `tests/test_validate_ontologies.py`.
Compare exact five-module projections, ownership of headers, foreign subjects and anonymous axioms, graph-isomorphic edit facts, report links and generated documentation.
Mutate a captured registry input before finalization and require rejection.

**Recovery.**
Restore the coherent import and consumer arrangement together if public import use, output identity or bare planning changes.
Isolate the registry change before altering validation semantics.

### SLICE-003 — Prove active release identity before qualification

**F06 · REQ-006 · AC-006 · DEC-006 · QA-006 · P0**

The [registry loader](../../scripts/ontology_policy/modules.py) accepts optional active fields.
[Active assembly](../../scripts/ontology_policy/cli.py) checks a digest only when present.
Prefix comparisons accept the bare Core ontology and reject a foreign `core-other` identity as a Core mismatch.
The audit's five actual active records matched.
Adverse inputs were in-memory variations.

**Decision.**
Validate the current `uoa:ActiveSet` membership and its reviewed module records as one complete selection.
Preserve predecessor records and the ability to describe non-active fixtures and candidates.
For an active member require exactly one module identity, reviewed namespaces, working locator, artifact locator, version IRI and valid SHA-256.
Enforce one active version per module, no duplicate binding or unaccounted member, and agreement between the selected artifact, its own header, version IRI, public coordinates and captured raw bytes.
Preserve existing explicitly allowed trailing-slash distinctions.
Do not infer activation from a filename, a `latest` alias, historical receipt metadata or the equivalence of a working file.
The current ISO/IEC working and active files already differ.

Resolve an owned import by exact reviewed ontology identity and version-path boundaries.
Require its exact resulting version pin in candidate and active validation.
Refuse an unversioned owned import, missing or ambiguous version, stale pin or future substitution.
A distinct foreign namespace keeps its foreign status.
Preserve looser document browsing and historical catalog resolution as separate operations.
Use the same validated active inventory for the real [publication gate](../../scripts/ontology_policy/publication.py) and ownership bridge.
Never silently filter incomplete members out of a receipt check.
Keep candidate replacement and draft selection semantics distinct.

**Proof.**
Extend `tests/test_ontology_policy_cli.py`, `tests/test_ontology_entity_changes.py`, `tests/test_publication_gate.py` and the bridge test.
Pair September's artifact with July's version, remove a digest, change a byte, omit a member, duplicate a binding and change a version header in isolated fixtures.
Expect the appropriate input/context error and no new qualifying receipt.
An earlier receipt must not admit changed inputs.
Prove a coherent candidate replacing its dependants, the exact active set, legitimate foreign imports and an unrelated similarly prefixed IRI.
Verify the signed recipe's expected artifact set using `tests/test_website_publication_cli.py` and `tests/build/website-build.integration.test.js`.

**Recovery.**
Hold publication on mismatch.
Report the module and failed identity, preserve the last qualified set and regenerate evidence only after the actual source is reconciled.
This plan changes no activation record or ontology bytes.

### SLICE-004 — Follow deleted subjects across the whole validation set

**F05 · REQ-005 · AC-005 · DEC-005 · QA-005 · P0**

The audit's Core deletion left an unchanged Extended subclass pointing at the removed class.
Draft validation reported seven violations on that survivor.
Critical-fix filtering retained zero and returned success.
The old local-only reference check ran before union construction.
A critical fix remains diagnostic even when successful.

**Decision.**
Classify each current source against its own comparison.
Accumulate deletions first, then resolve surviving references across all current sources.
Preserve ownership and source provenance.
Keep previous graphs outside the live union.
Use RDFLib's existing indexes or a single reverse walk over relevant assertions.
Do not scan the full union once per deleted identifier.
Cover direct references and references through owned blank-node restrictions, lists and axiom structures using the existing ownership and rooted-closure semantics.
Visit shared anonymous structures for each relevant owner with cycle protection.
Preserve surviving original focus identities.
Keep `uoc:refersToDeleted` distinct from `uoc:changeKind`.
An incoming link alone cannot mark its target changed.
The [scope filter](../../scripts/ontology_policy/validation.py) retains affected survivors and applicable affected header results.
Preserve the accepted historical-fix scope, exclude unrelated old defects and leave static full-set validation unchanged.
Do not introduce a new SHACL obligation.

**Proof.**
Run `tests/test_ontology_entity_changes.py`, `tests/test_ontology_policy_cli.py`, `tests/test_ontology_policy_reports.py` and `tests/test_ontology_policy_engines.py`.
Use the two-module fixture with a deleted Core class, retained Core control, unchanged Extended subclass, unrelated defective class and a shared nested restriction.
Reverse module order.
Require the exact independently identified survivor rule/focus pairs, failure on its blocking results, no extra modified duty and no activation receipt.
Include missing comparisons, no deletion, reserialization, an unavailable required candidate comparison and an absent approved fix scope.
Compare the same supplied graph facts at both engines and the separately filtered CLI summary.
Retain the native results graph unaltered.
Count graph visits as modules, deletions and references grow independently.

**Recovery.**
A wrong positive or omission holds scoped use.
Retain diagnostic full-set output and original comparisons.
A full draft cannot authorize a critical-fix disposition.

### SLICE-005 — Rewrite complete unstable import sets without changing other bytes

**F07 · REQ-007 · AC-007 · DEC-007 · QA-007 · P0**

[Alias production](../../scripts/build/ontologyAliases.js) detects RDF imports semantically but rewrites literal `owl` and `rdf` prefixes.
One successful replacement can conceal a second unchanged internal pin.
Preserve existing stable alias selection by the greatest eligible dated name per directory.
That operation does not confer policy activation.

**Decision.**
Use [XML expanded names](https://www.w3.org/TR/REC-xml-names/) and the [RDF/XML resource-attribute contract](https://www.w3.org/TR/rdf-syntax-grammar/#resourceAttr).
Derive targets from the same alias inventory that emits routes.
Preserve Universal unstable destinations, ISO/IEC edition 4 stable destinations, foreign references and the existing no-import behavior.
Require a unique eligible destination and a complete account of all original internal import statements.
Do not silently substitute a different version or rewrite text in a comment.

**First discriminating observation.**
On a small mixed-prefix fixture compare the original bytes with a known exact expected output.
Inspect namespace-resolved opening-tag events in the installed Saxes API used by [catalog reading](../../scripts/build/readOntologySourceCatalog.js) and compare the semantic result through [RDF parsing](../../scripts/rdfXmlToJsonLd.js).
Parser position is a cursor, not a proven attribute byte span.
Establish reliable mapping between admitted source text and raw replacement spans, including BOM, CRLF, non-ASCII text, entity escapes, alternate quotes and inherited `xml:base`.
If the existing interface suffices, make only the proven substitutions and reparse.
If exact mapping cannot be established, stop this branch for the selection assessment above.
Never introduce a hand-written XML parser or silently switch to a reserialized document.
A supported input that cannot be handled losslessly blocks release of this change.
Reject invalid XML and unresolved or contradictory internal targets before output.
Do not narrow supported syntax to make the experiment pass.

**Proof.**
Extend `tests/build/ontology-aliases.test.js`, `tests/build/ontology-assets.test.js` and `tests/build/website-build.integration.test.js`.
Include two distinct equivalent prefixes in one file, bound RDF attribute aliases, comments alongside real imports, foreign-only imports and repeated declarations.
Assert exact unchanged regions and the complete expected RDF import set.
Remove a routed dependency and require [candidate declaration](../../scripts/build/buildWebsiteCandidate.js) to refuse.
Exercise aliases, JSON-LD and CSV from the same capture.
Verify dated, historical and full outputs remain independently identified.

**Recovery.**
Reject partial candidates.
Preserve the last accepted site and rebuild all affected representations together before re-attempting qualification.

### SLICE-006 — Give every unpinned query one catalog lifetime

**F02 · REQ-002 · AC-002 · DEC-002 · QA-002 · P0**

The [Node composition](../../packages/universal-ontology-query/src/createNodeOntologyQueryModule.js) and [lexical query](../../packages/universal-ontology-query/src/createOntologyQueryModule.js) independently cache discovery.
The audit observed a July search followed by September resolution on one instance.
Resolution also succeeded after close.

**Decision.**
Let one per-instance owner admit and retain the current catalog bytes, parsed document and digest.
Share its operation across readiness, lookup, search, context and connections.
Keep it platform-neutral, with the [repository](../../packages/universal-ontology-query/src/fileSystemOntologyQueryArtifactRepository.js) supplying bytes.
Publish current state only after validation.
Reuse [waiter-aware work](../../packages/universal-ontology-query/src/createWaiterAwareSharedOperation.js) for concurrent reads.
A cancelled waiter leaves other live waiters intact.
A failed or abandoned first load publishes nothing and permits a later retry.

An explicit historical digest selects its own verified content address without replacing current discovery.
A pinned first request must not seed the unpinned session.
Validate membership, graph scope, dataset digests, cursor criteria and selection digest on reuse.
Missing historical data fails explicitly.
Keep the existing bounded immutable index cache and per-request dataset reservations.
Do not retain an unbounded historical catalog per cursor.
Identical current inputs should require one successful discovery read per live instance and no polling.

A closing session refuses new readiness, resolution, search, context and connection work, cancels owned pending work and prevents late completion from repopulating state.
Await actual termination.
Keep browser lexical behavior and HTTP channel semantics separate from Node filesystem context.

**Proof.**
Extend `node-ontology-query-module.test.js`, `ontology-query-module.test.js`, `waiter-aware-shared-operation.test.js` and `file-system-ontology-query-artifact-repository.test.js` in the [query tests](../../packages/universal-ontology-query/tests).
Use two real, valid catalog generations and a switchable byte adapter.
Exercise A readiness, B publication, A search and A resolution.
Reverse first callers, race concurrent cold calls, abandon all waiters and reject invalid bytes.
A new process must discover B and still resolve a retained A snapshot without changing its next unpinned result.
Retire A in the fixture and require a pinned error.
Assert every public operation after close and close during load.
Finish through `ontology-context-transports.integration.test.js`, the stdio and local HTTP suites and `tests/build/ontology-query-package-interfaces.test.js`.

**Recovery.**
On disagreement stop the affected reader, preserve immutable generations and restart against a verified catalog.
Never repair a pin by redirecting it to the latest discovery file.

### SLICE-007 — Validate complete release requests before selection

**F03 · REQ-003 · AC-003 · DEC-003 · QA-003 · P0**

A request for `universal/core` and `unknown/no` returned ten search matches while resolution rejected the unknown family.
The cursor test using `universal/unused` currently assumes omission.
The [documented release contract](../mcp/local-development.md#release-selection) requires rejection.

**Decision.**
Share the pure validation of every explicit family and family/version reference against the admitted catalog.
Apply existing input schemas first.
Distinguish invalid syntax, unknown family and missing release using the established error vocabulary.
Preserve request order and idempotent repeats.
Only after complete validation apply operation-specific policy.
Lexical operations may select multiple releases.
Node context requires exactly one distinct root before expanding its graph selection.
Keep the existing default lexical family set, explicit working selection, active and latest distinctions, and the actionable ambiguous-root error.
Never fill gaps from another family or release.
Build per-catalog lookups only when they avoid repeated work and keep their lifetime tied to the immutable catalog.
Avoid a second source of truth for release flags.

**Proof.**
Reuse the two query module suites, `universal-ontology-mcp-server.test.js`, `ontology-context-transports.integration.test.js` and `tests/webmcp/ontology-entity-definition-resolver.test.js`.
Reject a valid plus unknown family in both orders, a valid plus missing exact release, a family lacking an active release, an invalid root and conflicting versions.
Count zero release-index and dataset reads after a failed reference check.
Require the exact error code at the appropriate boundary.
Do not turn SDK input rejection into an application success.
Replace the invalid cursor fixture with real admitted identities.
Preserve same-criteria continuation, object-member permutation, ordered-list sensitivity, explicit pin conflicts and changed-filter rejection.
Prove valid multi-release lexical resolution and valid one-root graph search.

**Recovery.**
Document the intentional removal of partial successes.
A caller relying on them must submit a valid scope.
Do not silently filter invalid requests for compatibility.

### SLICE-008 — Carry historical labels into every relevant answer

**F04 · REQ-004 · AC-004 · DEC-004 · QA-004 · P0**

[Extended on 1 February 2019](../../src/universal/extended/20190201) gives `BeiDouNavigationSatelliteSystem` the English title “BeiDou Navigation Satellite System”.
Lexical resolution and direct stdio context returned that title.
Artifact context returned an empty label list.
Across 131 releases with historical titles, ten entity-release pairs had no ordinary fallback label and 17,148 had different text.
These are comparison candidates, not 17,148 proven defective answers.

**Decision.**
Keep [field history](../../packages/universal-ontology-projection-policy/data/field-property-history.v1.json) authoritative.
Compose the complete role set inside the projection workspace.
Preserve single-property display selection versus all applicable evidence properties.
Pass applicable label predicates alongside definition predicates and legacy source interpretations from the Node selection into `ontologyContextQueries.js`.
Bind each graph to its own release.
Keep direct documents gated by verified authored identities in `ontologyDocumentProjectionPolicy.js`.
Unverified files retain standard interpretation.
No physical filename or coincidental namespace establishes UO history.
Preserve the exact predicate, language, datatype, literal, graph and assertion references.
Do not synthesize source evidence or conflate an entity citation with a definition annotation.
Preserve lexical ranking and the independent UI, CSV and UML presentation contracts.

**Proof.**
Pair the historical BeiDou example with Core `AccountNumber` where the title and RDFS label differ.
Exercise each series immediately before and at its history transition, a mixed historical import, ambiguous labels, a lexical near-match with different language and a non-UO filename lookalike.
Check the independently read original assertions through resolution, context, direct stdio, website and CSV.
Require the historical assertion where evidence is exposed.
Verify presentation according to each consumer's own rule.
Use `ontology-projection-properties.test.js`, `ontology-release-query-index.test.js`, `ontology-context-queries.test.js`, `node-ontology-query-module.test.js`, `direct-ontology-releases.integration.test.js`, `tests/ontology-view-model.test.js` and `tests/json-ld-to-csv.test.js`.
Check WebMCP and `tests/uml/ontology-metadata-xmi.test.js` when shared projection changes.
Reconcile all ten missing-fallback cases and compare the remaining corpus by role and release.
A string-only match is insufficient.

**Recovery.**
Keep the original assertion bytes.
A context-only correction should not change index bytes.
If projection changes serialized content, regenerate affected generations, verify new digests and reassess pinned-result meaning before promotion.

### SLICE-009 — End catalog interference between the website and local MCP

**F01 · REQ-001 · AC-001 · DEC-001 · QA-001 · P0 · D1**

The [website](../../scripts/build/ontologyAssets.js) and [standalone generator](../../scripts/generateOntologyQueryIndexes.js) both use [the artifact builder](../../scripts/build/createOntologyQueryArtifacts.js).
The former omits the policy inventory and OASIS catalog.
The latter supplies both, as does [development refresh](../../scripts/runOntologyMcpDevelopment.js).
The same discovery path can therefore describe different capabilities even when readiness passes.

| Audit observation using the same 164 inputs | Website | Local filesystem |
| ------------------------------------------- | ------: | ---------------: |
| Catalog members                             |     164 |              167 |
| Active publications                         |       0 |                5 |
| Members with known ownership                |       0 |               39 |
| Unresolved import declarations              |     121 |              108 |
| Graphs in current Core selection            |       3 |                6 |

Counts describe this checkout.
Derive expected membership and import coverage independently from the approved activation records, actual headers and reachable bindings for each candidate.
Only six current Core graphs are expected in the enriched fixture, covering Core, Reference Data, ISO/IEC edition 4, SKOS, Gregorian and OWL-Time.
Unavailable historical imports remain explicit gaps.

Max selected separate destinations under D1, superseding the preference for identical catalogs in the [October consistency audit](../reviews/2026-10-21-semantic-consistency-audit.md#91-decisions-for-the-owner).
The September context decision requires one current contract and permits physical separation for runtime reasons.
The [browser contract](../webmcp-ontology-entity-definition-lookup.md) fixes the same-origin query URL.
A shared release with identical source and projection inputs must have identical lexical index and dataset bytes.
Verify this by digest and by following the public browser lookup.
Different policy or import inputs can legitimately change the snapshot identity and catalog bytes.
No new document format is implied.

**Decision.**
Preserve `dist/query/v1/catalog.json` for website and WebMCP and its existing generated-JSON requirement.
Reserve a distinct repository-local root for enriched filesystem artifacts.
Evaluate `.agent-tools/ontology-query/v1` first.
The exact local path depends on the coverage check below.
The installer, CLI and HTTP development refresh must agree on it.
Carry the decision through `scripts/set_up_mcp_servers.py`, `runLocalOntologyMcpServer.js`, `universalOntologyMcpStdioConfiguration.js`, help and user examples.
Distinguish the repository convention from a separately distributed executable's existing explicit root.
The [JSON policy](../../.json-quality.json) excludes untracked installation state.
Preserve the current generated-artifact checking obligation at the new location.
Before committing to the path, prove supported native coverage or select an isolated location with equivalent checks.
Any policy edit requires exact approval.
Enforce distinct publication destinations, including explicit conflicting output overrides in the repository.
Never redirect a supplied path silently.
Keep operator-selected independent roots, explicit working snapshots and the separately supplied channel-staging root.
Do not infer capabilities solely from a nonempty active list.
A working snapshot or foreign corpus may legitimately have none.
In v2 an absent `ownershipPolicySha256` means no authority to decide activation.
Never interpret a false flag without policy evidence as proof of inactivity.
Reject an unsupported active query with an explicit capability diagnostic.
Distinguish an unavailable import catalog from confirmed absence of imports.

Trace `npm run serve:mcp-stdio` through the packaged stdio entry.
It has no repository-specific default-selection layer today.
Pass the repository root choice explicitly when selecting the local profile.
Keep the separately invoked executable's HTTP default, its documented relative filesystem default and explicit CLI or environment overrides unless a separate compatibility decision changes them.
Test both launch paths and the working-directory rules.
Confirm that shared artifact staging always takes an explicit root and never exports a private working snapshot.

**Publication boundary.**
Keep local ownership inputs and additional dependency datasets out of the website catalog.
Routine website jobs retain Node-only generation.
The signed recipe retains its independent Python qualification step.
Use `addQueryReferences` to verify every public source, index and dataset against the candidate.
A synthetic `external/.../dependency` identifier cannot substitute for an actual public file.
Publish immutable objects before replacing the local discovery file atomically.
Retain the previous local generation through interrupted website builds and failed local refreshes.

**Proof.**
Start clean, run real generation and website build in both orders with isolated outputs, restart the filesystem server between steps and use the [active Core example](../mcp/ontology-context.md#select-definitions-for-review).
Verify active and root-owned searches, import coverage, exact `Person` resolution, browser lookup and immutable replay.
Hash the other producer's discovery file and reachable members before and after each run.
Require zero changes, including on an interrupted run.
Compare shared index bytes directly and reject overlapping output destinations before the first write.
Repeat with explicit working and reduced latest-only generation in separate roots.
Mutate an input between capture and final admission.
Exercise missing bindings, unsupported directives, digest mismatch, an interrupted last write and an attempt to publish local-only data.
Require retained old discovery or a clearly refused candidate.
Do not claim a successful website or channel from a valid helper map.

Extend `tests/build/ontology-query-artifacts.test.js`, `ontology-context-artifacts.test.js`, `ontology-assets.test.js`, `ontology-mcp-development.test.js`, `ontology-mcp-stdio-development.test.js`, `stage-ontology-query-artifact-channel.test.js`, `built-ontology-page.test.js` and `website-build.integration.test.js` in that directory.
Include `tests/json-quality.test.js`, setup tests and filesystem stdio configuration tests.
Generate only reachable imports.
Bound simultaneous capture and decoding by actual byte occupancy.
Measure worker launches for repeated imports and cold and warm runs with the same corpus.
Keep immutable catalog publication last and recheck all material source identities.

**Migration and recovery.**
Inventory existing roots and host arguments without rewriting user choices.
For managed filesystem consumers, regenerate into the separate root, verify active search, update the configured path with exact authority and restart the reader.
Include the previous shared path in migration tests.
Direct-document and HTTP users require no catalog migration.
Build a fresh candidate separately, verify its full manifest and open it with the intended server before switching any managed consumer.
Preserve earlier immutable objects needed by accepted snapshot references.
Verify retained evidence by digest before carrying it to a new root.
Never copy a mixed mutable discovery file over the new generation.
Leave explicit existing roots intact until migrated with authority.
No automatic fallback from a missing enriched root to a website catalog.
A failed switch retains the earlier approved root and user documents.
Stop public promotion on unexpected file membership.

### SLICE-010 — Make the default repository document reproducible

**F13 · REQ-013 · AC-013 · DEC-013 · QA-013 · P1 · D2**

The [installer](../../scripts/set_up_mcp_servers.py) and [development launcher](../../scripts/runOntologyMcpDevelopment.js) both name `src/universal/core/20260912`.
The [README](../../README.md) still describes automatic filesystem index generation.
Direct-document setup is already the default.

**Decision.**
Both guides describe the current repository Core.
The active registry is the reviewed authority.
The matching hard-coded dates demonstrate today's example but do not establish an independent pin.
Resolve the unique active Core during setup and repository development startup.
Require its exact dated member below `src/universal/core/` before granting access to the startup file.
The startup file grants access independently of the optional additional root.
Keep the development default file-only and retain the installer's existing `src/universal` root.
Check the version and actual captured bytes against the reviewed record.
A successful `Person` lookup is insufficient because both versions can contain it.
Use the existing capture and source identity mechanisms.
Avoid reading a second file after validation and assuming the bytes stayed identical.
Preserve the Node-only [development quick start](../mcp/local-development.md#quick-start).
Prefer a checked projection of the active Core locator and digest under the same activation review.
If reading the registry directly, evaluate the existing Oxigraph Turtle operation against Python's authoritative registry with exact agreement and rejection tests.
No runtime Python call from direct development startup.
Do not add a new parser or expose a new command-line option solely for this check.
Generate concrete setup arguments from the verified selection.
Installed hosts retain that explicit selection until a separately authorized rerender and reload.
The standalone executable keeps its independent HTTP default.
A checked-in projection or managed host edit must follow the exact configuration approval rule.

Explicit files, roots, modes, syntax, import bindings, filesystem sources and HTTP choices retain precedence and conflict checks.
No extra ontology root, file or server is authorized.
Update the README and both MCP guides for the direct default, explicit artifact refresh, configuration checks and switching.
Keep the existing distributed binary independent of checkout-specific defaults.

**Proof.**
In an isolated repository fixture, move the active record to a coherent second Core while keeping a newer unrelated date.
Verify the decision through ordinary development startup, rendered arguments, real stdio `list_ontologies`, search, resolution and context, with no index generation for direct mode.
Test missing and ambiguous Core, stale digest, an unrelated locator, a source change between selection and capture, explicit source, filesystem refresh and conflicting options.
Exercise the no-write `--check` against the tracked Claude and Codex documents.
Even an unreadable machine-local Antigravity document must remain uninspected by that check.
Exercise all three setup templates only in controlled fixtures.
Verify the prior installed selection before reload and the new reviewed version afterward.
Use `tests/test_set_up_mcp_servers.py`, both MCP development tests, `direct-ontology-stdio.integration.test.js`, `universal-ontology-mcp-stdio-configuration.test.js` and `tests/distribution/universal-ontology-mcp-documentation.test.js`.
Separately check the packaged help and deployment-neutral startup.

**Recovery.**
Report stale host projections before replacement.
Updating `.mcp.json`, `.codex/config.toml` or the local `.agents/mcp_config.json` requires separate exact approval.
Preserve existing unrelated host content.
Do not run live setup to test a template.

### SLICE-011 — Isolate cancellation and finish direct-view shutdown

**F08 · REQ-008 · AC-008 · DEC-008 · QA-008 · P0 · D3**

[Direct views](../../packages/universal-ontology-query/src/createFileOntologyWorkspace.js) post concurrent calls to one worker.
A request abort currently stops the worker and rejects all pending calls.
The audit observed a cancelled search also cancel an independent resolution and remove the only view.
A standalone process awaiting normal close exited with an unsettled top-level await.
The [existing test](../../packages/universal-ontology-mcp-server/tests/direct-ontology-stdio.integration.test.js) explicitly expects active cancellation to evict a view.
D3 supersedes that eviction expectation for ordinary request cancellation.
Keep separate coverage of worker loss.

**Decision.**
Separate request ownership from worker ownership.
Reuse the active-versus-queued distinction in [store execution](../../packages/universal-ontology-query/src/createOntologyStoreExecution.js) without conflating a disposable artifact store with a retained direct view.
The [document worker](../../packages/universal-ontology-query/src/ontologyStoreWorker.cjs) holds the only loaded copy.
The file may already be gone.
The existing active-cancellation test aborts immediately after dispatch.
It does not establish whether the worker began that read.
For each view, bound the admitted requests including queued work, keep a single executing request where needed, preserve the original deadline from admission, and remove cancelled queued calls without stopping the active worker.
Preserve independent cancellation of shared opens.
Settle an ordinary cancellation immediately with `QUERY_CANCELLED`.
Remove a queued request without dispatching it.
For an executing read, keep its worker and immutable view alive.
Drain and discard an already executing read's late response under its original hard deadline.
It must not reach another caller, advance its cursor or release capacity prematurely.
The current direct limits are eight pending calls per worker and a 15-second deadline.
Keep a draining worker busy until settlement, including for close-view admission.
Do not copy the artifact execution limits into this path.
Expire a queued deadline in isolation.
An executing hard deadline, crash or explicit shutdown terminates owned work.
Identify requests that cannot continue on the exact view and return the appropriate explicit failure.
Do not substitute another current view or silently reopen mutable files behind an issued handle.
After unexpected loss of the default, require an explicit choice or reopen before answering an unqualified request.
Other explicitly selected ready views remain usable.

Await actual worker termination before releasing ownership or reporting normal close.
The [Node worker lifecycle](https://nodejs.org/api/worker_threads.html#workerunref) allows an unreferenced worker to stop keeping a process alive.
Avoid relying on an unrelated timer or a live test runner to mask premature exit.
Keep the existing distinction between urgent failure return and normal awaited disposal.
Stdio EOF aborts lifecycle work and allows ten seconds for closure.
HTTP gives active requests ten seconds to drain before forced cancellation.
Do not extend public deadlines merely to make shutdown pass.

**Proof.**
Extend `direct-ontology-pagination.integration.test.js`, `direct-ontology-stdio.integration.test.js`, `direct-ontology-http.integration.test.js` and the store and waiter suites.
Use deterministic barriers and real worker cases.
Start resolution on Core, enqueue search, cancel only search and require resolution and the next query to complete.
Reverse the order.
Include all-waiter cancellation, busy close, late messages, saturation, deadline, crash, lost input file, repeated close, another live view and operator shutdown.
Require an observed worker-start barrier before cancelling an executing call with a live queued sibling.
Hold the worker at that barrier until the cancelled caller has settled.
Verify the same view is still listed and still occupies capacity.
Release the worker before the original deadline, discard the late answer and require the sibling to succeed on its original handle.
Repeat with a stalled read and prove the hard deadline was never reset.
A second barrier must hold one call queued while its own deadline expires.
Exercise [multi-view search](../../packages/universal-ontology-query/src/createOntologyWorkspaceSearch.js), replay a retained cursor after a cancelled page and verify that neither offsets nor the default view change.
Remove the backing file after opening to expose any hidden reload.
Run an otherwise idle child process that opens the real document, awaits close and emits a final marker.
Require exit zero, marker once, no unsettled-await warning and no remaining owned worker.
Verify EOF and HTTP shutdown separately.
Track concurrent workers, queued work, captured bytes, retained views, recovery overlap and time until capacity returns.
Test actual bundled worker and WASM assets as well as source code.

**Recovery.**
Refuse new work while the affected worker is terminating.
Preserve unaffected views.
A hard-lost view requires an explicit authorized reopen and a fresh identity.
On a regression hold the changed bundle and retain the prior reviewed distribution.

### SLICE-012 — Preserve the activation result through cleanup failure

**F10 · REQ-010 · AC-010 · DEC-010 · QA-010 · P0**

In [local MCP setup](../../scripts/set_up_mcp_servers.py), the transaction's final loop deletes staged temporary files before handling backup cleanup.
A simulated denial on an unchanged staged copy raised `PermissionError` after another publication and suppressed later cleanup.

**Decision.**
Keep one coordinator for preparation, replacement, rollback and final cleanup.
Separate the state transitions and their reporting without replacing the existing native file operations.
The transaction owns only its exact staged paths and backups.
Record the observed original state, intended published state, displaced file and installation progress.
Complete all preconditions before the first effect and repeat the existing guarded checks at each destination.
The commit point follows every successful replacement and displaced-state check.
Before it, preserve the primary failure, roll back in reverse order where the live state is still ours and preserve competing edits and unique recovery copies.
After it, failure to remove an inactive temporary or superseded backup is a reported cleanup obligation.
It cannot change a committed activation into a reported rollback.
Attempt each independently safe cleanup even after a denial.
Retain the original diagnostic and all meaningful secondary conflicts.
Name the exact recoverable paths locally without echoing document contents.
Respect process interruption and the repository setup lock.

**Proof.**
Extend `tests/test_set_up_mcp_servers.py`.
Pair an unchanged destination with a real replacement in a disposable fixture.
Deny only the first temporary removal.
Require committed bytes, a warning, later cleanup attempts and no second activation on an unchanged retry.
Inject preparation failure, failure halfway through activation, simultaneous cleanup refusal, backup denial, concurrent creation or edit, failed rollback and interruption at each ownership transition.
Compare content and execution permissions independently, including user-owned host sections and preserved recovery copies.
Use test doubles for reproducible denial and native temporary-directory tests on supported platforms for replacement guarantees.
Never point tests at real operator documents or perform a live download or install.

**Recovery.**
After ambiguous interruption inspect the actual destination and retained backup states before retry.
A concurrent edit or unknown disposition requires manual reconciliation by the owner.
Never guess which bytes to restore or sweep recovery paths by pattern.

## Integrated assurance and release

### Verification sequence

Use the [maintained development commands](../development.md#verification-commands) after inspecting their current lifecycle effects.
The examples below are available entry points for the proposed work.
They are not results of this plan.

1. Reproduce the smallest adverse case for the slice using the exact current consumer.
   Establish independent expected behavior from the source assertion, approved identity, documented API or native operation.
   Run the positive control first where a broken fixture could produce the same error.
2. Run focused Jest checks with `npm test -- --runInBand --runTestsByPath` followed by the named paths.
   For Python use `node scripts/runRepositoryPython.js -m unittest` followed by the applicable module or case names.
   Run `npm run test:ontology-policy` for changed validation semantics.
   Confirm discovery includes any newly added test.
3. Exercise shared contracts through the affected integration suites.
   Run `npm run test:unit` for the shared query and projection workspaces.
   Check both Python families through `npm run test:python -- --family python-only` and `npm run test:python -- --family node-backed` when validating their routing.
   Preserve the existing Windows and Ubuntu obligations.
4. Before freezing the candidate, settle scoped formatting and lint, generated projections and test fixtures.
   Use `npm run format:check` and `npm run lint` as applicable.
   Preserve source-specific exclusions and historical artifacts.
   Re-run affected behavioral checks after meaningful fixes.
5. Against the frozen cumulative change, reconcile `npm test -- --runInBand`, `npm run test:python`, `npm run check:editing-policy`, policy accessibility where affected, `npm run build:verify` followed by `npm run check:json:generated`, and the applicable independent assurance.
   Use `npm run check:qualification` where selected and avoid repeating its expensive constituents on unchanged inputs solely for reporting.
6. For active-policy assurance run `npm run validate:ontologies -- --purpose latest-active` only in the intended isolated evidence location.
   Compare the real Jena results using the existing engine test and configuration.
   Missing Jena or a skipped comparison is a proof gap.
   Require exact active bytes, independently expected focus sets and disposition of changed warnings.
   Never convert the audit's 191 warnings into a permanent allowance.
7. For delivery exercise `npm run build:mcp-package`, application-bundle verification, real stdio and HTTP consumers and the selected package tests.
   For affected site work verify full ontology receipts, generated routes, browser exports and paired XMI recovery.
   Native UML readers, platform archives, container, registry or public origin require the corresponding separately authorized qualification before any such claim.
   The ordinary package switch does not provide that evidence.

Use clean controlled fixtures for operations that emit reports, replace mutable catalogs, invalidate receipts, write package outputs or stage host files.
Never overwrite another run's evidence or reuse a dirty working root as a sealed candidate.
Check for persistent environment side effects before setup, scripts and tests.
Use the repository `.venv` for Python, with process-local settings only.
An unavailable dependency, incompatible runtime or omitted platform leaves the associated proof outstanding.

### Independent assurance and configuration

- Use the R2 prior baseline and an independent verifier for the exact cumulative candidate.
  The verifier derives expected catalog membership, historical labels, deletion focus sets and transaction outcomes independently of the producing code.
  Check altered readers and writers, actual paths, new cases and negative-control sensitivity.
  Retain ordinary code review and the required specialist dispositions.
- The policy reviewer covers RDF identity and scope.
  The runtime reviewer covers worker lifetime and resource occupancy.
  The release reviewer covers host-file recovery, generated bytes, CI ownership and distribution inputs.
  Reuse existing reviewers and evidence where their scope and independence suffice.
- For changed parsing, filesystem, concurrency, trust or privileged workflow boundaries, record applicable triggers under SEC-01.
  The authorized native provider owns that assessment against the frozen target.
  Missing authority or unavailable coverage remains explicit.
  This planning task starts no scan or review.
- Current configuration approval is empty.
  Prefer existing runtime seams and test owners.
  If implementation requires any configuration edit, stop that affected change and present the exact file, setting, smallest diff, behavioral and pipeline consequences and reversal to Max.
  Examples include a host projection, a generated-output policy, a new workspace export or a workflow dependency.
  The decisions in this plan grant no such approval.
- Keep scope and Git ownership distinct.
  Apply repository formatting and lint to every authorized commit path.
  Use the installed `committing-to-git` workflow and verify signatures.
  Follow the accepted checkpoint and review schedule.
  No new branch, worktree, push, GitHub write, installation or deployment follows from this plan.

### Evidence, observation and recovery

For each slice retain the baseline and tested revision, material inputs and tool identities, selected check and actual cases, expected and observed outcome, raw evidence location, omissions and owning disposition.
Record supporting and contrary evidence.
Preserve the original identities of earlier results.
Use native execution evidence when managed.
Keep working notes and raw logs outside the tracked plan.
Remove spent scratch only when its consumers finish.
Preserve unique fault evidence and recovery copies.

| Observer and stage                                             | Inspect                                                                                           | Abort or hold when                                                                                          | Safe response                                                                                       |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Query maintainer, isolated generation and first local consumer | Catalog identity, selected releases, graph count, unresolved reasons, labels and cursor replay    | A valid query changes scope, a pin falls forward or two generators interfere                                | Keep the prior verified root and reader available. Reconcile dependencies and regenerate privately. |
| Policy maintainer, candidate and first activation              | Active locators, digests, exact refusal, scoped survivors, native results and receipt             | Any unexplained member, missing focus, new blocker or engine disagreement                                   | Withhold activation. Preserve the reviewed record and evidence. Requalify the corrected set.        |
| Website maintainer, private candidate                          | Source and alias edges, public member set, JSON-LD, CSV, full and XMI bindings                    | Wrong target, partial rewrite, leaked local material or receipt mismatch                                    | Withhold sealing or promotion. Rebuild and reverify the affected representations together.          |
| MCP and installer maintainers, isolated source then bundle     | Outstanding requests, worker exit, actual destination identity, rollback state and retained files | Collateral cancellation, unsettled shutdown, unexplained live bytes or missing recovery evidence            | Stop rollout. Preserve current files and reconcile under the original ownership.                    |
| CI maintainer, first authorized PR and main runs               | Revision, selected families, actual platform jobs and aggregate                                   | A required test is absent, skipped unexpectedly, reused on invalid inputs or accepted at the wrong revision | Hold integration and use the existing complete checks until selection is corrected.                 |

Use bounded existing diagnostics and local evidence.
Avoid logging queries, ontology text, private paths, raw host files or unbounded identifiers to shared telemetry.
Do not add a metrics service.
Stage changes through fixtures, real local corpus, isolated packaged applications and private website candidates before any authorized release.
Verify both the accepted current reader and the candidate against retained inputs where compatibility is claimed.
Keep artifact document format 2, the existing website transport paths, canonical digests and pinned evidence.
No authored-data backfill is planned.
If semantics or representation cannot coexist, stop that delivery, specify a versioned migration with exact reader eligibility and retention, and obtain an amended baseline.
Never reinterpret an old digest or promise rollback to an incompatible reader.
After an irreversible public effect, restrict the affected operation and forward-fix through the release owner.
No release is part of this task.

### Replanning rules

Recheck only the affected decision when a new consumer appears, an input boundary moves, a supported XML form loses byte fidelity, membership or historical interpretation changes, a recovery path cannot preserve identity, or measured resource use violates the operating envelope.
An unexpected failing test with a valid oracle calls for diagnosis and repair.
A contradicted acceptance criterion or an additional public obligation needs Max's decision.
Continue independent slices under their existing authority.
A private refactor, helper name or relocated equivalent seam does not require a new product decision.

Completion requires evidence for all thirteen acceptance criteria and applicable quality scenarios, disposition of every review finding and proof gap, and a distinct release decision for any later activation.
