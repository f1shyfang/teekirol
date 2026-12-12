# Conversations legacy origin cutover

Use this runbook before applying the case-origin migration to a database with legacy web-chat deliveries.

## Cutover order

1. Close ingress to new sessions and submissions and let in-flight handlers settle. Keep the existing authenticated, guarded retry route available only to authorized drain traffic.
2. Capture a synchronized snapshot of the DB and matching private files. Inventory and classify the rows read-only using the checks below. Record counts and opaque IDs in restricted storage.
3. Run the targeted [bodyless retry](#production-retry-request) for each eligible row while new work stays closed.
4. Repeat the read-only inventory and confirm each result from durable records. Record an owner and a reason for each residual hold.
5. Stop and exclude the old processes. Terminate their DB sessions, remove the old role's login and write grants, and separately retire its connector access.
6. Capture the final quiesced, matched pre-upgrade pair after the drain. Preserve history and apply the [origin migration](../packages/db/prisma/migrations/20261215150000_bind_case_origin_capability/migration.sql).

- An approved hold may retain unresolved operations and their statuses. The migration quarantines ambiguous cases and their queued pending, in-flight or unknown operations.
- The generation floor does not by itself identify all old writers, and DB origin triggers are not a comprehensive old-binary exclusion. The stop and retirement steps remain required.
- Fixture rehearsal never substitutes for connector retirement.

## Production retry request

The production request is a bodyless `POST /channels/web-chat/messages/:clientMessageId/retry` carrying the original `x-teekirol-chat-session` header, sent through an authorized old-main ingress ([web-chat controller](../apps/api/src/channels/web-chat/controller.ts)).

Proceed only when the inventory establishes all three facts.

- One unique original tenant, file session and private address.
- The original authenticated client delivery plus the canonical message identity.
- The exact committed checkpoint together with its admitting decision.

Never replay from message text, time proximity or address alone. Scope the checkpoint by tenant, channel and original session/client delivery. An unbound existing case must be verified through the exact stored participant/binding and must be the same case at retry. Require one linked opening intake attachment and the authorized checkpoint/verification result, with no additional operation or booking effect. Check the attachment and effect counts in durable records after the response. On `409 intake_not_committed`, `503 chat_unavailable` or an uncertain booking outcome, stop and record the row for operator disposition. An unavailable control needs investigation before any further authorized retry.

The checkpoint lookup uses the tenant, original session and client delivery. Preserve the separate guard fingerprint key configuration, which the local fixture derives from its operator credential. Preserve restricted data without logging it.

## Classification

Classify each row before deciding whether to retry it.

1. Attached and provable.
2. Checkpoint only, no inbound.
3. Unbound inbound, no case.
4. Committed first case missing the opening attachment or file pointer.
5. Proven case with later incomplete work.
6. Unresolved or conflicting evidence.

A checkpoint or an unattached inbound with no associated case has no case to classify. A missing file pointer alone does not establish ambiguous origin when DB opening proof exists. A committed first case that is missing its DB proof is ambiguous. Origin `unproven`, capability `read_only`, with the existing quarantine.

A proven legacy web-chat origin requires these facts in the database.

- One customer channel/address binding.
- One authenticated attached opening message matched to the original delivery by company, message, channel, address, delivery ID and receive time.
- Opening receive time equal to `ServiceCase.createdAt`.
- No authenticated case inbound at or before case creation from a different channel or address than the sole customer binding.
- At least one case-linked inbound intake decision for the opening message with outcome `allow` or `redact`. Require a non-null `previousDecisionId` and join it under the same company to the original inbound intake decision on the same channel. The previous decision must allow or redact that exact message and either predate case assignment or name the same case. If its message ID is null, require the checkpoint tied to that decision to name the same message on the same channel.

For non-web channels the migration can use a matching opening `message_received` audit as an alternative to the intake chain.

Match the original session, endpoint, private address and scoped checkpoint before an operator retry. The migration classifies cases from database evidence.

The [SQL rehearsal](../tests/acceptance/conversations/rehearse-cutover.sh) stages parent-format rows and checks classification, quarantine and the writer fence. The authenticated application drain requires its own rehearsal on a synchronized copy.

## Screen before retry

Screen for holds and challenges, handoff, acknowledgments, existing operations including unresolved or unknown ones, and effects and connector records.

Escalate a refusal, missing access or unresolved effect through the named existing operator disposition. An expected proof prompt is distinct from booking completion.

When a case exists without a file pointer, prove the same existing case through the original authorized main path, without reassigning privileges or recreating state.

## Post-migration checks

After the migration, start the fence-aware candidate with `CONCIERGE_CONVERSATIONS_API_ENABLED=false` and check its ordinary routes and the persisted fence.

- `GET /health` returns 200.
- `POST /v1/conversations` returns the normal route-miss envelope, and a legacy chat session can reopen.
- The generation fence and origin classifications remain in force.
- Preserve case and operation quarantine rows. Reconcile the migration's new quarantine entries with the pre-upgrade hold inventory.

## Capture, restore and rollback

Capture a snapshot of the pre-upgrade DB plus the matched private session, verification and synthetic booking/provider fixture state, or accountable provider evidence where the state is not a fixture.

For the bounded rehearsal, run the old binary only on a separate restore of the final pre-upgrade pair, with isolated test access and matching fixtures. Keep the old release fenced out of the upgraded DB and connector. A restore predates the new classifications and quarantine, so carry forward the protected hold record and reassess unresolved work. Any acknowledged writes after the chosen snapshot need reconciliation before an operational restore.

## References

- [Phase fence proof](conversations-api-sdk-plan.md#1-prove-the-fences-on-a-dark-composition)
- [Web-chat controller](../apps/api/src/channels/web-chat/controller.ts)
- [Chat gateway](../apps/api/src/concierge/chat-gateway.ts)
- [Bind case origin capability migration](../packages/db/prisma/migrations/20261215150000_bind_case_origin_capability/migration.sql)
- [Cutover rehearsal](../tests/acceptance/conversations/rehearse-cutover.sh)
