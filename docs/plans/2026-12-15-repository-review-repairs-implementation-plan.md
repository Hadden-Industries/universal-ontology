# Repository review repairs

## Delivery decision

Repair the eight observations in *UO: Review Repository Code* in four local increments.
The user authorized implementation, repository configuration required by this plan, detailed signed local commits and native review after each slice.
No configuration edit is expected.
Keep this branch and checkout.
Exclude pushes, external reviewers, releases, installations, deployments and changes to persistent environment settings.

Use the HISEW methodology from `software-engineering-workflow` at `d59099ee73e9c92c60a6726b6b9837340d06dbf7` with this plan, the task record and Git checkpoints.
The starting tree was clean at `cceed08da0e75065f3e2a9042331f99ae2c49c0d`.
The intervening Markdown Quality update since the reported inspection did not change these paths.
The original review was static.
The observations below identify reachable defects and the checks that must demonstrate them.

Route the combined change as **R2** because concurrent cache clients share durable state, failed startup affects availability, and receipt publication and CLI acceptance cross process boundaries.
The accepted baseline is the requested repair of those observed failures subject to the existing contracts below.
Preserve schemas, storage locations, limits, release identities, tool signatures and ontology content.
Keep successful reads useful, failed builds visibly incomplete and displayed destinations meaningful.
A process restart can hide a startup bug, and a cached result can hide selection of the wrong generation.
Exercise both cold and repeated use.

## Decisions after drafting

The existing contracts resolve the implementation choices.
All four slices can proceed once the plan is checked and committed.

1. Treat only `ENOENT` on an optional child as absence.
   A required cache root that cannot be listed still fails.
   Use the existing missing-file result for an open race.
   Preserve the final identity check on a handle that opens successfully.
2. Keep pruning awaited so the cache can protect the selected index during the attempt.
   Section 9.6 permits an incomplete eviction after verification.
   Continue to propagate cancellation, including cancellation during warning delivery.
   Do not broaden the fallback rules.
3. Let the next SDK opening trigger recovery.
   Cache success for the process lifetime.
   Clear only a failed active attempt and distinguish its rejection from the result of closing an acquired workspace.
   Apply one loopback-option rule to both local source families.
4. Use the receipt reservation and an exclusive handle as the ownership boundary.
   A collision remains an error.
   On successful rename, relinquish the pending name immediately.
   The next build must never adopt earlier partial bytes.
5. Apply the link decision to the lexical creator because projection intentionally collapses identifiers and literals.
   Require an explicit web destination or a URN with a namespace and a value.
   Keep the existing source, reference and entity columns under their current contracts.

## SLICE-001 · Preserve a verified query across concurrent cleanup

**F1 — Disappearing entries.**
In `packages/universal-ontology-query/src/persistentOntologyQueryArtifactCache.js`, tree verification tolerates missing metadata but still descends into a lease directory after its owner can release it.
Channel and artifact listings take metadata after enumeration.
A file can also disappear between metadata and opening.
The normal writers prune older generations, evict files or quarantine them under a different lifetime from these readers.

- **AC1.**
  At the affected child operations, use the cache's missing-path and optional metadata semantics.
  On disappearance, continue with siblings or return the existing missing-file result.
  Keep required root enumeration, non-missing failures, ownership, type, identity and digest checks intact.
- Use real fixture directories and the existing filesystem port to remove an observed lease, generation, digest directory or artifact at a deterministic boundary.
  Assert the removal took place, a surviving generation remains readable and an eligible sibling is still evicted.
  Exercise an open after removal and retain the permission-error control.
- Preserve the sorted generation search and oldest-first eviction.
  Do not retry entire scans, serialize all readers or count a disappeared file as newly available.
  A blanket catch would hide a failed parent listing and could skip protection of the current catalog.

**F3 — Failed maintenance.**
The [MCP design, section 9.6](../specs/2026-08-31-distributable-local-universal-ontology-mcp-server-design.md) makes pruning best effort.
In `persistentHttpOntologyQueryArtifactRepository.js` both calls can instead reject a valid result.

- **AC2.**
  Keep state installation and index verification mandatory.
  Only after they succeed, attempt pruning with the original protected digests.
  Preserve cancellation and report a failed maintenance attempt through the bounded operational event writer.
  Never include a path, exception or query.
  Event delivery failure cannot change the result.
- Exercise both paths through the public repository, loopback origin and disk cache.
  Fail only the prune port, compare the exact selected bytes, check pinning and the warning, and require no stale fallback.
  Check cancellation, an unavailable index and existing corrupt-input cases.
  A fallback to a different release would fail even if bytes were returned.
- Run `persistent-ontology-query-artifact-cache.test.js` and `persistent-http-ontology-query-artifact-repository.test.js` under `packages/universal-ontology-query/tests`.
  Include the MCP operational event tests.
  Direct cache callers must still see genuine inspection failures.

## SLICE-002 · Recover stdio sessions and validate their source

**F2 and F6 — Startup and shutdown.**
The installed `@modelcontextprotocol/server` 2.4.0 opening loop in `dist/stdio.mjs` can invoke the factory again after failure.
In `packages/universal-ontology-mcp-server/src/runUniversalOntologyMcpStdioServer.js`, a rejected initialization stays cached and is subsequently counted as a rejected close.

- **AC3.**
  Share one pending attempt.
  Propagate its error to all current waiters, allow one fresh attempt on a later opening and reuse the first successful workspace.
  Do not schedule background retries or start work after lifecycle abort.
- **AC4.**
  Close the transport and any successfully acquired workspace once, including a late success.
  A rejected acquisition supplies no workspace to close.
  Preserve actual close failures, deadline behavior, safe diagnostics and protocol-only stdout.
- Drive the captured factory with a controlled rejection, concurrent waiters and a later request.
  Reverse the order of shutdown and rejection.
  Observe close counts, exit status, signals and progress after the error.
  Exercise the installed SDK opening path where feasible.

**F7 and F8 — Source selection and order.**
The parser checks incompatible value options in document mode but the loopback option is a separate flag.
The search-order explanation in `createUniversalOntologyMcpServer.js` straddles the direct-mode return.

- **AC5.**
  In `universalOntologyMcpStdioConfiguration.js`, reject the HTTP-only flag for file and root document sources with the same option-specific exit code 2 as filesystem artifacts.
  Preserve valid loopback HTTP, normal local sources and diagnostic modes.
  Cover environment-selected documents too.
- **AC6.**
  Rejoin the explanation at the artifact search registration.
  Preserve direct tool registration and observable search-before-resolve order.
  Use preservation evidence for this comment.
- Run the stdio server and configuration suites under `packages/universal-ontology-mcp-server/tests`, the direct stdio integration and semantic transport tests.
  The runner owns sharing, the SDK owns opening and the parser owns compatibility.

## SLICE-003 · Make interrupted receipt sealing recoverable

**F4 — Pending receipt ownership.**
Both website and standalone generation use `completeFullOntologyBuild` in `scripts/build/fullOntologyAssets.js`.
A failed exclusive path write can leave a partial file before the ownership flag is set.
A later build correctly refuses to overwrite an existing reservation.

- **AC7.**
  After admission, input checks and output verification, acquire the pending file with the existing exclusive Node filesystem API.
  Ownership begins on successful creation.
  Finish and close the handle before renaming.
  On a failed write, close before removing owned pending bytes.
  Preserve the failure and any existing foreign file.
  Never clean up the destination on successful publication.
- Inject a partial write and I/O failure through the filesystem boundary, confirm no sealed receipt or owned pending bytes survive, retry without manual deletion and pass the normal verifier.
  Keep the existing foreign-file refusal and changed-producer checks.
- Use `tests/build/ontology-query-publication-faults.test.js` and `tests/import-closure/create-full-versions.test.js`.
  Check the website caller at integration.
  The producer digest changes, so rebuild evidence for the changed source.
  Retain the receipt format, output checks and reservation order.

## SLICE-004 · Render creator names as text

**F5 — Creator links.**
The 2019 core Account class carries the literal `Maksym Shostak` in `src/universal/core/20190201`.
The versioned projection selects the historical creator property.
`src/ontologyViewModel.js` supplies its lexical value, then `src/ontology.js` forces every creator into an anchor.

- **AC8.**
  Preserve the projected value.
  Render a name, relative reference, malformed destination or unsupported scheme as escaped, non-interactive text.
  Link absolute HTTP and HTTPS destinations and supported URNs.
  Preserve the readable label, link attributes, sorting, CSV and unrelated identifier cells.
- Use the existing browser URL parser without a page base for absolute destinations and the existing HTML escaping and rendering path.
  Do not infer identity from labels or change the shared RDF projection.
  Per-value work stays proportional to the displayed text.
- Exercise the built page in Chrome through `tests/build/built-ontology-page.test.js`.
  Verify visible creator text, absence of unintended anchors and markup, and working positive destinations.
  Retain download, sorting, view-model and CSV regressions.

## Execution and evidence

1. Commit the resolved plan first.
   Use the existing root `npm test -- --runInBand --runTestsByPath` with the listed repository-relative files.
   Add `-t` for focused diagnosis.
   Record discovered behavioral failures before changing executable code, then run focused and affected checks.
   Use disposable fixtures, real readers and deterministic barriers.
   Never edit a live cache to simulate failure.
2. Integrate in numbered order.
   Cache and stdio share a consumer.
   Receipt sealing and creator rendering meet in the website build.
   The fixes are otherwise independent.
   Keep the tests with their implementation.
   Inspect the selected changes, run targeted Prettier, ESLint and Git whitespace checks and make a signed, detailed per-file checkpoint through the installed commit skill.
3. Run native Codex review from the repository root at GPT-6.3 Astra Max against each full commit ID.
   Verify diff access and a substantive verdict before proceeding.
   Reproduce relevant findings and review the cumulative change from the original slice's parent through any corrective commit.
   Retain scope, verdicts and proof gaps with the task.
4. On the final source, run affected package and website checks, including `npm run build:verify` and `npm run check:json:generated` after a successful build.
   Use existing installed tools.
   Local Node 26.15.0 and npm 12.2.3 support development checks.
   CI selects Node 26.14.0.
   Local results do not qualify a release.
5. The final ordinary review must clear before any permitted Codex Security work.
   Record exact coverage and any unavailable assurance separately.
   External review is excluded.
   No release decision follows from these local checks.

## Recovery and observation

The maintainer can observe the warning stream, next SDK opening, actual exit code, accepted build receipt and rendered Creator cell.
A persistent maintenance warning warrants inspecting cache health and disk usage.
No new cache budget, cleanup daemon, migration or backfill is required.
Retain existing failed evidence and unknown pending files for owner inspection.
An abrupt process death or failed cleanup can require manual recovery.
Use a scoped forward fix or reverse the affected source and tests in a separately authorized change.
Rebuild generated outputs and receipts together.
Never re-enable a stale receipt by copying it back.
Revisit only the dependent decision if the installed SDK cannot retry, a purported missing child is a required root, a reader requires different creator semantics or file ownership cannot be established.
Keep prior observations tied to their inputs and rerun affected checks after changes.
