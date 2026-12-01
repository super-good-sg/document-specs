# Feature Specification: Async Job Contract

**Feature Branch**: `docs/SIE-27/async-job-contract`

**Created**: 2026-11-30

**Status**: Draft

**Input**: User description: "SIE-27: Complete the v1 async job contract for submitting voice and multi-document scan jobs (POST /media), polling job status independently per job (GET /jobs/{id}), and the Job schema's typed results, terminal errors, and retry semantics. Extracted orders must stay pending until the user explicitly confirms them. Contract-only change (OpenAPI + schemas); no worker/queue/provider/UI implementation."

Linear: [SIE-27](https://linear.app/sieu-nguyen/issue/SIE-27/24-async-job-contract). Depends on [SIE-25](https://linear.app/sieu-nguyen/issue/SIE-25) (merged). Builds on `docs/contracts/openapi.v1.yaml`'s existing `POST /media` / `GET /jobs/{id}` / `Job` baseline (business-doc.md's "Capture → Extract → Review → Confirm" order flow).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Submit and poll a single voice job (Priority: P1)

A user records a voice note. The app uploads it and gets back exactly one job to poll. The app polls that job until it resolves, then shows the extracted order for review.

**Why this priority**: This is the baseline async path everything else extends; voice-to-order and voice-to-product both depend on it.

**Independent Test**: Upload one audio file. Response is an array with exactly one Job. Poll `GET /jobs/{id}` until `status` is `succeeded` or `failed`; a `succeeded` order-extraction job's `result` is a pending order.

**Acceptance Scenarios**:

1. **Given** an audio upload of type `order-extraction`, **When** the upload is accepted, **Then** the response is an array containing exactly one `Job` with `status: pending`.
2. **Given** a job whose extraction succeeds, **When** the client polls `GET /jobs/{id}`, **Then** `status` is `succeeded`, `result` is present and matches `order-schema.v1.json`, and `result.status` is `pending` (never `confirmed`).
3. **Given** a job whose extraction fails for a non-retryable reason, **When** the client polls, **Then** `status` is `failed`, `error` is present, and `error.retryable` is `false`.

---

### User Story 2 - Submit and poll a multi-document scan (Priority: P1)

A user photographs a stack of receipts in one scan. The app uploads it and gets back one job per detected document. Each job is polled and resolves independently — one document's extraction can fail while another succeeds, and the client must be able to tell them apart and show each result as it arrives.

**Why this priority**: This is the structural reason the contract is an array of jobs rather than one combined job; it is explicitly called out in both the business doc and the existing `POST /media` description.

**Independent Test**: Upload an image containing two documents. Response is an array of two Jobs with distinct ids. Poll each `id` independently; one can reach `succeeded` while the other is still `processing` or reaches `failed`.

**Acceptance Scenarios**:

1. **Given** a scan containing N documents, **When** the upload is accepted, **Then** the response is an array of exactly N `Job` objects, each with its own `id`.
2. **Given** two jobs from the same scan, **When** one succeeds and the other fails, **Then** polling each job's `id` independently reflects its own terminal state without affecting the other.
3. **Given** a multi-document scan where every document succeeds, **When** the client confirms one extracted order, **Then** the other extracted orders remain `pending` until confirmed separately (order-level confirmation is per order, not per scan).

---

### User Story 3 - Distinguish running, succeeded, and terminally-failed jobs (Priority: P1)

A client polling a job must be able to tell, from the response alone, whether to keep polling, show a result for review, or show a terminal error with no further polling expected.

**Why this priority**: Acceptance criterion from the ticket; without a documented state machine, clients cannot build a correct polling loop.

**Independent Test**: Inspect the `Job` schema and its description: `pending`/`processing` mean keep polling, `succeeded`/`failed` are terminal, and `result`/`error` are present exactly when the status requires them (already schema-enforced via `allOf`, extended here for retry fields).

**Acceptance Scenarios**:

1. **Given** `status` is `pending` or `processing`, **When** the client reads the job, **Then** neither `result` nor `error` is required, and the client is expected to poll again.
2. **Given** `status` is `succeeded`, **When** the client reads the job, **Then** `result` is present and `error` is absent.
3. **Given** `status` is `failed`, **When** the client reads the job, **Then** `error` is present and `result` is absent, and no further state transition occurs for that job id.

---

### User Story 4 - Understand retry behavior without building the retry engine (Priority: P2)

A client developer needs to know, from the contract alone, which failures the server retries automatically, what the job looks like mid-retry, and what it looks like once retries are exhausted — without the contract committing to any particular worker/queue/provider implementation (out of scope here).

**Why this priority**: Explicit acceptance criterion; lower priority than P1s because it refines the terminal-state contract rather than introducing a new path.

**Independent Test**: Read the `Job` schema's `attempt`/`maxAttempts` fields and the `error.retryable` flag; confirm the description states retries reuse the same job id and never create a new one.

**Acceptance Scenarios**:

1. **Given** a transient extraction failure (e.g. the extraction provider timed out or rate-limited), **When** the server retries, **Then** the same job id keeps `status: processing`, `attempt` increments, and no client action is required or possible to trigger the retry.
2. **Given** retries are exhausted without success, **When** the client polls, **Then** `status` becomes `failed` (terminal), `attempt` equals `maxAttempts`, and `error.retryable` is `true` (retries were attempted and ran out, as opposed to failing fast).
3. **Given** a non-retryable failure (e.g. unsupported file type, corrupt upload), **When** it occurs on the first attempt, **Then** the job goes straight to `status: failed` with `attempt: 1`, `maxAttempts: 1`, and `error.retryable: false`.
4. **Given** any retry history, **When** the client inspects the job, **Then** there is exactly one job id for the whole attempt sequence — retries never mint a new job, and `result`/`error` always describe the latest (or final) attempt only.

### Edge Cases

- A job upload for a scan that detects zero documents: out of scope for this ticket (existing `POST /media` already requires `minItems: 1`; whether zero-document scans are rejected at 400 or surfaced some other way is unchanged here).
- A client polls a job id that belongs to another user, or does not exist: unchanged `404` behavior (already covered by the existing `NotFound` response).
- A client polls after a job has been failed for a long time: still returns the same terminal `failed` job; there is no expiry/TTL in v1 (not raised by the ticket, not addressed here).

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: `POST /media` MUST return exactly one `Job` per detected document (one for any voice upload, N for an N-document scan), each independently pollable via its own `id`.
- **FR-002**: `GET /jobs/{id}` MUST let a client distinguish non-terminal (`pending`, `processing`) from terminal (`succeeded`, `failed`) status without inspecting anything beyond the `Job` object.
- **FR-003**: A `succeeded` order-extraction `Job`'s `result` MUST be a pending order (`result.status == "pending"`); no job result is ever pre-confirmed.
- **FR-004**: The `Job` schema MUST expose retry progress (`attempt`, `maxAttempts`) so a client can show "retrying" state without a dedicated status value.
- **FR-005**: A terminal `failed` `Job`'s `error` MUST state whether the failure was retried-and-exhausted or failed fast as non-retryable (`error.retryable`).
- **FR-006**: Retries MUST reuse the same job id; the contract MUST NOT introduce a client-facing retry/resubmit endpoint (worker/queue implementation is out of scope for this ticket).
- **FR-007**: The OpenAPI contract MUST include worked examples for: a single voice job, and a two-document scan where one job succeeds and one fails.
- **FR-008**: All changes MUST pass `npm run lint:openapi` and the focused contract test (`node --test scripts/openapi-contract.test.mjs`) with no unrelated schema or path changes.

### Key Entities

- **Job**: Existing entity (`id`, `type`, `status`, `result`, `error`, `createdAt`, `updatedAt`), extended with `attempt` and `maxAttempts` (retry progress) and tightened so a `succeeded` order-extraction job's `result.status` is always `pending`.
- **JobError**: New entity — the shape of `Job.error`. Extends the existing generic `Problem` (RFC 9457) with `retryable: boolean`, since `Problem` is shared by every other endpoint's error responses and should not carry job-specific retry semantics.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A client implementer can write a correct polling loop (when to keep polling vs. stop) reading only the `Job` schema and its description, with zero follow-up questions about status meaning.
- **SC-002**: A client implementer can show "attempt 2 of 3" style retry progress and a correct terminal error message (retried-and-failed vs. non-retryable) using only fields on `Job`/`JobError`.
- **SC-003**: Every extracted order a client can see through a `Job` result requires an explicit, separate confirm action before it affects stock (zero auto-confirmed orders, enforced structurally by the schema, not just by description).
- **SC-004**: The updated contract lints and passes the focused contract test on the first run after edits (no iteration needed to fix structural errors).

## Assumptions

- **Retry mechanism is server-internal and automatic.** The ticket excludes worker/queue/provider implementation, so this spec documents retry *semantics as observed by a polling client* (same job id, `attempt`/`maxAttempts`, `error.retryable`) rather than the retry engine itself (backoff schedule, max-attempts value, which provider errors map to retryable). Those are implementation details for the backend ticket that builds the worker.
- **Retryable classification is binary and reported after the fact**, not predicted in advance: a client cannot ask "will this retry?", only "did this job retry before failing?" (`error.retryable`). This avoids the contract committing to a specific error taxonomy (e.g. HTTP-style 4xx/5xx mapping) that belongs to the extraction provider, which is out of scope here (`iorderextractor-gemini-first-adapter` pattern).
- **No job cancellation or manual retry endpoint in v1.** Not requested by the ticket or business-doc.md; the only client-facing recovery path today is business-doc.md's "manual entry: fallback when extraction fails".
- **Multi-document scan jobs are independent for confirmation too**: confirming one extracted order never touches the others' `pending` status (existing `order-schema.v1.json`/`/orders/{id}/confirm` behavior, unchanged by this ticket).
- **No new path or schema file**: this ticket only extends `Job`/adds `JobError` inside `openapi.v1.yaml`; it does not touch `order-schema.v1.json`, `product-schema.v1.json`, or any other path.

## Known Limitations

- **`npm run lint:openapi` reports 82 warnings (baseline: 3) once this ticket adds worked examples to `Job`.** This is a confirmed `@redocly/cli` tool limitation, not a schema defect, and it predates this ticket:
  - **Root cause**: `Job.allOf` ties `result`'s shape to `type` via branches like `then: { properties: { result: { $ref: './order-schema.v1.json' } } }` (written at SIE-25, unchanged here). `order-schema.v1.json` declares its own `$id` and is *also* referenced from `Job.properties.result.oneOf`. Redocly's example validator implicitly closes every `properties`-bearing schema (as if `unevaluatedProperties: false`) unless told otherwise, and its evaluated-properties tracking cannot cross a `$ref` into an externally-`$id`'d resource referenced this way — so it reports every sibling field of `Job` (and every field of the nested `result`) as "unevaluated" the instant *any* example is attached anywhere that resolves to the `Job` schema, regardless of which fields the example sets.
  - **Pre-existing, not introduced by SIE-27**: adding a single minimal example (no `attempt`/`maxAttempts`/`JobError`) to the baseline (pre-SIE-27) `Job` schema reproduces the same warnings. Fully dereferencing (`redocly bundle -d`, what `scripts/openapi-contract.test.mjs` uses for its structural assertions) and compiling the result with real `ajv` (not Redocly's patched instance) independently reproduces the same root cause as a hard `reference "...order-schema.v1.json" resolves to more than one schema` error, on the baseline schema too -- confirming this is inherent to the SIE-25 `oneOf` + per-type `allOf` combination, not anything added here.
  - **Not fixable in scope without a prohibited tradeoff**: removing or restructuring the `allOf` type-tying (e.g. folding it into `oneOf` branches at `Job`'s top level, or dropping it) would weaken the schema and breaks `scripts/openapi-contract.test.mjs`'s existing (pre-SIE-27) assertions that `Job.allOf` ties `type` to `result`'s title. Disabling `no-invalid-media-type-examples` or passing `allowAdditionalProperties` in Redocly config would suppress the rule rather than fix the finding. Both are out of bounds per this ticket's instructions.
  - **Evidence the schema (not the examples) is correct**: every example payload was validated directly with a real, unpatched `ajv` 2020-12 validator: (1) the `succeededOrderStillPending` example's `result` validates standalone against `order-schema.v1.json` with zero errors; (2) both `JobError` example payloads validate against the `JobError`/`Problem` schema with zero errors; (3) a copy of the real, bundled `Job` schema with only the two offending `then.properties.result.$ref` branches removed (everything else identical: `additionalProperties: false`, the `oneOf` on `result`, the succeeded/failed `required` rules, `attempt`/`maxAttempts`) validates all 5 `GET /jobs/{id}` example payloads with zero errors -- isolating the two pre-existing `$ref` branches as the sole, exact source of all 79 new warnings.
  - **Disposition**: kept the examples (a verified, tool-independent asset) and did not alter the schema. `npm run lint:openapi` still exits `0` ("Woohoo! Your API description is valid.") -- these are warnings, not errors -- and `node --test scripts/openapi-contract.test.mjs` passes all 8 assertions.
