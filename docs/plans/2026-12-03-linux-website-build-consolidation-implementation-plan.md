# Universal Ontology Linux website build consolidation

**Accepted on 3 December 2026.** This plan addresses audit finding F3.

## Baseline and approvals

- Existing checkout `chore/tooling-and-external-ontology-updates` at `664aabf09c5b7e94e935f12bc68f32bafb34bc87`, clean at plan start.
- **R2.** Pull request validation and full qualification share a revision-bound CI admission contract. Changing which job supplies the Ubuntu generated-JSON result can weaken a required check if the route is incomplete. The repository owner decides the scope and exact configuration edits.
- The owner directed implementation of this plan on 3 December, authorizing its three specified workflow changes under the repository’s [AGENTS.md](../../AGENTS.md). HISEW confirmed that the earlier execution had released the checkout.
- Use this existing checkout. Preserve exact source selection and the operating-system coverage through the named gates.

## Acceptance

- **AC-1.** A plan requiring the website job uses one Ubuntu build for website compilation and required generated-JSON validation on the same checkout. The required `website` job fails on either operation.
- **AC-2.** A plan without the website job still builds and validates generated JSON on both Ubuntu and Windows in the development workflow. Windows remains selected for every development JSON matrix.
- **AC-3.** PR and reusable repository checks continue to verify the plan and admit the required jobs for the exact revision. A failed, cancelled, skipped, or wrong-revision website job cannot satisfy a plan that requires it. Existing full qualification and routine main CI callers exercise the same ownership rule.

## SLICE-001 Build once when the website job is required

Full qualification currently selects both `website` and `development`. Their Ubuntu lanes build from `github.sha` using the same repository selectors. Both parent workflows already require a website result for website plans and handle it through the common gate. The website job can own generated-JSON validation of the build it already runs. [Plan selection](../../scripts/selectPullRequestChecks.js) · [Gate](../../scripts/evaluatePullRequestChecks.js)

The exact configuration changes are these:

- In [.github/workflows/pr-validation.yml](../../.github/workflows/pr-validation.yml) and [.github/workflows/repository-checks.yml](../../.github/workflows/repository-checks.yml), add `npm run check:json:generated` immediately after the existing direct website build and before the revision is reported. Use the locked development dependencies for that check. Pass the Linux JSON ownership flag to `development-checks.yml` from the exact selected plan when it requires `website`.
- In [.github/workflows/development-checks.yml](../../.github/workflows/development-checks.yml), add a boolean workflow-call input with a default of false. Select Windows only for the JSON matrix when that input is true and the same plan requires `website`. The ordinary default and plans without `website` select both platforms.

Keep `website` as the real job that produces and checks the Linux build. The parent gate already requires both the selected development and website results. Co-locating the operations uses the same workspace and avoids a new uploaded artifact or another evidence format. Preserve the configured JSON policy and the job’s existing timeout.

The reusable scope step derives a matrix exclusion from the accepted plan, the caller’s ownership flag, and the repository Ubuntu runner policy. The ordinary two-platform matrix remains the fallback. The PR qualification consumer uses the same route when it expects the job inventory of the trusted PR workflow. It requires the website result alongside Windows JSON validation whenever the plan selects the website job.

## Verification and release

- Protect the route with focused tests of both workflow callers and the reusable matrix. The required-website case exercises one Ubuntu build and one Windows build. The absent-website and default-input cases retain both development lanes. A mismatched flag on a plan without `website` still schedules Ubuntu.
- Exercise the common acceptance path with successful and failed inputs. Prove a missing, cancelled or wrong-revision result cannot pass for a plan that requires `website`, including the routine main CI path that can reuse the Node check.
- Run the existing workflow and scope tests. On the local checkout, pair `npm run build:verify` with `npm run check:json:generated` under the documented toolchain and check that tracked inputs stay stable. The native JSON limits and generated output requirement are acceptance criteria. Use authorized hosted evidence to establish the actual Ubuntu and Windows matrix counts.
- HISEW records affected verification and the review against the exact candidate. If the route omits a platform or the gate accepts a missing or stale result, hold the change and revert caller ownership and reusable matrix selection together.
