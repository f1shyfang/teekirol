#!/usr/bin/env bash
#
# Populated cutover rehearsal for the case-origin capability fence.
#
#   bash tests/acceptance/conversations/rehearse-cutover.sh            # stage, migrate, assert, tear down
#   KEEP=1 bash tests/acceptance/conversations/rehearse-cutover.sh     # keep the container for inspection
#
# What it proves, on a disposable local database it owns:
#
#   1. Every *parent* migration is taken from a pinned Git commit, not from the working tree, so
#      the populated parent schema this rehearsal starts from cannot drift with the change under
#      test. The candidate migration is the only file read from the worktree.
#   2. A populated parent-format dataset is staged first, in the shape the parent actually wrote:
#      authenticated deliveries in "InboundDelivery" beside the "CaseMessage" rows that name them,
#      intake decisions carrying the channel they admitted, and one whole confirmed booking chain.
#      The proven histories are web-chat, email, SMS, voice and WhatsApp. The ambiguous ones are a
#      voice history whose authenticated inbound does not match its creation instant, a WhatsApp
#      history with two conflicting customer bindings, a web-chat history whose intake decision
#      has no previous decision, a web-chat history whose previous decision admitted a different
#      message, a web-chat history whose delivery record is absent, a history with no customer
#      participant, plus a second tenant that has its own evidence.
#   3. The migration classifies each case from its own tenant-scoped evidence. Proven histories
#      keep exactly the capability they had; ambiguous ones become read-only, unknown origin and
#      are quarantined together with the effects they had already queued. A customer confirmation
#      with a bare confirmed status, or with a result that disagrees with it, is *not* a booking
#      capability. Evidence references and historical row counts are asserted, not inferred.
#   4. The barrier is real for a writer that never reads a new flag: a case cannot commit without
#      an origin, nor with a proven origin that has no evidence at commit; a lower writer
#      generation cannot record one; proposal, confirmation, approval and operation rows are
#      refused unless the bound case is a proven legacy booking case; an origin keeps its binding;
#      an operation keeps the case, proposal, action, key and digest it was created with; origin
#      rows cannot be widened, rewritten, rebound or deleted; the cutover generation cannot be
#      lowered; and evidence and refusals are append-only.
#   5. The operator-controlled half of the cutover is exercised rather than assumed. The role the
#      parent release ran as is created with its pre-cutover grants, shown to log in and write a
#      parent table, then has its pre-existing connections terminated and is made NOLOGIN and
#      revoked *before* the candidate is applied. The trigger refusals are then demonstrated by a
#      separate, deliberately over-granted test role, so the truly old role stays excluded. A
#      rollback (application removed, database left as migrated) resurrects neither the old role's
#      access nor any capability: the fence, the classifications and the quarantine survive, and
#      the role is re-verified independently.
#
# This is the SQL half of the cutover only. Retiring the old connector, moving live traffic and
# rolling back a running application process are Phase 1C/4 obligations: nothing here starts,
# stops, supervises or inspects a process. The rollback rehearsed below is the database left as
# migrated with the application removed.
#
# Only counters and pass/fail lines are printed; no company, case, address, decision or value.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
# The parent migration head this rehearsal starts from: the approved plan head. The value is
# deliberately a literal commit and not `HEAD`, so a later commit or an edit in the working tree
# cannot change what "parent" means here.
PARENT_COMMIT="${CONVERSATIONS_CUTOVER_PARENT_COMMIT:-00181503050046421d87142de43421be325551c6}"
CANDIDATE_MIGRATION="20261215150000_bind_case_origin_capability"
CANDIDATE_SQL="$REPO_ROOT/packages/db/prisma/migrations/$CANDIDATE_MIGRATION/migration.sql"
MIGRATIONS_PREFIX="packages/db/prisma/migrations"

DB_USER=kingfisher
DB_PASSWORD=kingfisher
DB_NAME=cutover
IMAGE=postgres:16-alpine

COMPANY_A=4f3d2c1b-0a99-4b88-8776-655443322110
COMPANY_B=2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6d
OPERATOR_ID=9c000000-0000-4000-8000-000000000001

CASE_WEB_OK=11111111-1111-4111-8111-000000000001
CASE_EMAIL_OK=11111111-1111-4111-8111-000000000002
CASE_SMS_OK=11111111-1111-4111-8111-000000000003
CASE_VOICE_OK=11111111-1111-4111-8111-000000000004
CASE_WA_OK=11111111-1111-4111-8111-000000000005
CASE_SMS_NAKED=11111111-1111-4111-8111-000000000006
CASE_VOICE_BAD=11111111-1111-4111-8111-000000000007
CASE_WA_BAD=11111111-1111-4111-8111-000000000008
CASE_WEB_NOGUARD=11111111-1111-4111-8111-000000000009
CASE_WEB_WRONGPREV=11111111-1111-4111-8111-00000000000a
CASE_WEB_NODELIVERY=11111111-1111-4111-8111-00000000000b
CASE_NO_PARTICIPANT=11111111-1111-4111-8111-00000000000c
CASE_OTHER_TENANT=11111111-1111-4111-8111-00000000000d
CASE_API=11111111-1111-4111-8111-000000000020
CASE_NO_ORIGIN=11111111-1111-4111-8111-000000000021
CASE_NO_EVIDENCE=11111111-1111-4111-8111-000000000022
CASE_ROLLED_BACK=11111111-1111-4111-8111-000000000023
CASE_RAW_WRITER=11111111-1111-4111-8111-000000000024

MSG_WEB_OK=11111111-1111-4111-8111-000000000101
MSG_EMAIL_OK=11111111-1111-4111-8111-000000000102
MSG_SMS_OK=11111111-1111-4111-8111-000000000103
MSG_VOICE_OK=11111111-1111-4111-8111-000000000104
MSG_WA_OK=11111111-1111-4111-8111-000000000105
MSG_SMS_NAKED=11111111-1111-4111-8111-000000000106
MSG_VOICE_BAD=11111111-1111-4111-8111-000000000107
MSG_WA_BAD=11111111-1111-4111-8111-000000000108
MSG_WEB_NOGUARD=11111111-1111-4111-8111-000000000109
MSG_WEB_WRONGPREV=11111111-1111-4111-8111-00000000010a
MSG_WEB_NODELIVERY=11111111-1111-4111-8111-00000000010b
MSG_NO_PARTICIPANT=11111111-1111-4111-8111-00000000010c
MSG_OTHER_TENANT=11111111-1111-4111-8111-00000000010d

DECISION_WEB_PREV=11111111-1111-4111-8111-000000000301
DECISION_WEB_INTAKE=11111111-1111-4111-8111-000000000302
DECISION_WA_PREV=11111111-1111-4111-8111-000000000303
DECISION_WA_INTAKE=11111111-1111-4111-8111-000000000304
DECISION_WA_BAD_PREV=11111111-1111-4111-8111-000000000305
DECISION_WA_BAD_INTAKE=11111111-1111-4111-8111-000000000306
DECISION_VOICE_BAD_PREV=11111111-1111-4111-8111-000000000307
DECISION_VOICE_BAD_INTAKE=11111111-1111-4111-8111-000000000308
DECISION_NOGUARD_INTAKE=11111111-1111-4111-8111-000000000309
DECISION_WRONG_PREV=11111111-1111-4111-8111-00000000030a
DECISION_WRONG_INTAKE=11111111-1111-4111-8111-00000000030b
DECISION_NODELIVERY_PREV=11111111-1111-4111-8111-00000000030c
DECISION_NODELIVERY_INTAKE=11111111-1111-4111-8111-00000000030d
DECISION_OTHER_PREV=11111111-1111-4111-8111-00000000030e
DECISION_OTHER_INTAKE=11111111-1111-4111-8111-00000000030f

EVENT_EMAIL_OPEN=11111111-1111-4111-8111-000000000401
EVENT_SMS_OPEN=11111111-1111-4111-8111-000000000402
EVENT_SMS_RESULT=11111111-1111-4111-8111-000000000403
EVENT_SMS_LATE=11111111-1111-4111-8111-000000000404
EVENT_VOICE_OPEN=11111111-1111-4111-8111-000000000405
EVENT_NAKED_OPEN=11111111-1111-4111-8111-000000000406
EVENT_NAKED_MISMATCH=11111111-1111-4111-8111-000000000407

PROPOSAL_SMS=11111111-1111-4111-8111-000000000501
PROPOSAL_NAKED=11111111-1111-4111-8111-000000000502
PROPOSAL_VOICE=11111111-1111-4111-8111-000000000503
PROPOSAL_WA=11111111-1111-4111-8111-000000000504
PROPOSAL_NOGUARD=11111111-1111-4111-8111-000000000505

CONFIRMATION_SMS=11111111-1111-4111-8111-000000000601
CONFIRMATION_NAKED=11111111-1111-4111-8111-000000000602

OPERATION_SMS=11111111-1111-4111-8111-000000000701
OPERATION_NAKED=11111111-1111-4111-8111-000000000702
OPERATION_VOICE=11111111-1111-4111-8111-000000000703
OPERATION_WA=11111111-1111-4111-8111-000000000704
OPERATION_NOGUARD=11111111-1111-4111-8111-000000000705

DIGEST='sha256:0000000000000000000000000000000000000000000000000000000000000001'
OLD_WRITER_ROLE=cutover_legacy_writer
RAW_WRITER_ROLE=cutover_raw_writer

random_hex() { od -An -N4 -tx1 /dev/urandom | tr -d ' \n'; }
random_port() { echo $(( ( $(od -An -N2 -tu2 /dev/urandom | tr -d ' ') % 20000 ) + 20000 )); }

CONTAINER="teekirol-cutover-$(random_hex)"
PORT="$(random_port)"
ROLE_SESSION_LOG="$(mktemp)"

cleanup() {
  rm -f "$ROLE_SESSION_LOG"
  if [ "${KEEP:-0}" = "1" ]; then
    echo "Keeping container $CONTAINER on port $PORT"
  else
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

fail() { echo "FAIL [$1] $2" >&2; exit 1; }
ok() { echo "  ok  $1"; }

psql_db() { docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" "$@"; }
scalar() { docker exec -i "$CONTAINER" psql -tA -U "$DB_USER" -d "$DB_NAME" "$@"; }

# Run a statement that must be refused, and assert the reason it was refused.
expect_refusal() {
  local name="$1" expected="$2" sql="$3" err
  if err="$(docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" -c "$sql" 2>&1)"; then
    fail "$name" "the statement was accepted and should have been refused"
  fi
  echo "$err" | grep -qi "$expected" || fail "$name" "refused for the wrong reason: $(echo "$err" | head -1)"
  ok "$name"
}

# The same, as another database role: the refusal must come from the database, not from us.
expect_role_refusal() {
  local name="$1" expected="$2" role="$3" sql="$4" err
  if err="$(docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$role" -d "$DB_NAME" -c "$sql" 2>&1)"; then
    fail "$name" "the statement was accepted and should have been refused"
  fi
  echo "$err" | grep -qi "$expected" || fail "$name" "refused for the wrong reason: $(echo "$err" | head -1)"
  ok "$name"
}

expect_origin() {
  local name="$1" company="$2" case_id="$3" origin="$4" capability="$5" classification="$6" observed
  observed="$(scalar -c "SELECT \"origin\" || ',' || \"capability\" || ',' || \"classification\"
    FROM \"CaseOriginRecord\" WHERE \"companyId\" = '$company' AND \"caseId\" = '$case_id';")"
  [ "$observed" = "$origin,$capability,$classification" ] \
    || fail "$name" "expected $origin,$capability,$classification and found '${observed:-nothing}'"
  ok "$name"
}

case_evidence() {
  local company="$1" case_id="$2"
  scalar -c "SELECT count(*) FROM \"CaseOriginEvidence\"
    WHERE \"companyId\" = '$company' AND \"caseId\" = '$case_id';"
}

expect_evidence() {
  local name="$1" company="$2" case_id="$3" reference="$4" expected="$5" observed
  observed="$(scalar -c "SELECT count(*) FROM \"CaseOriginEvidence\"
    WHERE \"companyId\" = '$company' AND \"caseId\" = '$case_id' AND \"reference\" = '$reference';")"
  [ "$observed" = "$expected" ] \
    || fail "$name" "expected $expected stored evidence rows for that reference and found $observed"
  ok "$name"
}

# The image runs a temporary server to initialise the cluster, and only the second "ready to accept
# connections" line is the server this rehearsal talks to. Waiting on pg_isready alone races it.
wait_for_db() {
  local ready
  for _ in $(seq 1 120); do
    ready="$(docker logs "$CONTAINER" 2>&1 | grep -c 'database system is ready to accept connections' || true)"
    if [ "${ready:-0}" -ge 2 ] \
       && docker exec "$CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -tAc 'select 1' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# What the operator half has to leave behind: no login, no privilege of its own, no session.
#
# The ACL is read entry by entry, keyed on the role, rather than through has_schema_privilege: the
# parent release's role also inherits PUBLIC's USAGE on schema `public`, which is not a grant the
# cutover gave it and not one a revocation can take away. An entry granted to the role itself is.
role_exclusion_state() {
  scalar -c "SELECT (SELECT \"rolcanlogin\" FROM pg_roles WHERE \"rolname\" = '$OLD_WRITER_ROLE')::text
    || ',' || (SELECT count(*) FROM pg_class c, aclexplode(c.\"relacl\") a, pg_roles r
               WHERE r.\"rolname\" = '$OLD_WRITER_ROLE' AND a.\"grantee\" = r.\"oid\")::text
    || ',' || (SELECT count(*) FROM pg_stat_activity WHERE \"usename\" = '$OLD_WRITER_ROLE')::text
    || ',' || (SELECT count(*) FROM pg_namespace n, aclexplode(n.\"nspacl\") a, pg_roles r
               WHERE r.\"rolname\" = '$OLD_WRITER_ROLE' AND a.\"grantee\" = r.\"oid\")::text
    || ',' || has_table_privilege('$OLD_WRITER_ROLE', '\"ServiceCase\"', 'INSERT')::text
    || ',' || has_table_privilege('$OLD_WRITER_ROLE', '\"Operation\"', 'UPDATE')::text;"
}

# Every table this rehearsal counts, in one place, so "before" and "after" cannot drift apart.
scope_counts() {
  scalar -c "
SELECT (SELECT count(*) FROM \"ServiceCase\")
    || ',' || (SELECT count(*) FROM \"CaseParticipant\")
    || ',' || (SELECT count(*) FROM \"CaseMessage\")
    || ',' || (SELECT count(*) FROM \"InboundDelivery\")
    || ',' || (SELECT count(*) FROM \"GuardDecisionRecord\")
    || ',' || (SELECT count(*) FROM \"ActionProposalRecord\")
    || ',' || (SELECT count(*) FROM \"ConfirmationRecord\")
    || ',' || (SELECT count(*) FROM \"Operation\")
    || ',' || (SELECT count(*) FROM \"AuditEventRecord\")
    || ',' || (SELECT count(*) FROM \"Operation\"
               WHERE \"externalReference\" IN ('SYNTH-REF-1', 'SYNTH-REF-2'));"
}

[ -f "$CANDIDATE_SQL" ] || fail "candidate" "missing $CANDIDATE_SQL"

echo "==> starting $IMAGE as $CONTAINER on 127.0.0.1:$PORT (disposable, owned by this rehearsal)"
case "$PORT" in
  ''|*[!0-9]*) fail "port" "not a port" ;;
esac
if [ "$PORT" -lt 1024 ]; then fail "port" "refusing a privileged port"; fi
docker run -d --name "$CONTAINER" \
  -e POSTGRES_USER="$DB_USER" \
  -e POSTGRES_PASSWORD="$DB_PASSWORD" \
  -e POSTGRES_DB="$DB_NAME" \
  -p "127.0.0.1:${PORT}:5432" \
  "$IMAGE" >/dev/null

wait_for_db || fail "startup" "the disposable server never reached its final startup"
ok "the disposable server is up and finished initialising"

# --------------------------------------------------------------------------- parent migrations
echo "==> applying every parent migration from $PARENT_COMMIT"
PARENT_MIGRATIONS="$(git -C "$REPO_ROOT" ls-tree -r --name-only "$PARENT_COMMIT" "$MIGRATIONS_PREFIX" \
  | grep '/migration.sql$' | sort)"
[ -n "$PARENT_MIGRATIONS" ] || fail "parent" "the pinned commit has no migrations"
APPLIED=0
while IFS= read -r path; do
  name="$(basename "$(dirname "$path")")"
  [ "$name" = "$CANDIDATE_MIGRATION" ] && continue
  if ! git -C "$REPO_ROOT" show "$PARENT_COMMIT:$path" \
       | docker exec -i -e PGOPTIONS='--client-min-messages=warning' "$CONTAINER" \
           psql -q -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME"; then
    fail "parent" "migration $name did not apply from $PARENT_COMMIT"
  fi
  APPLIED=$((APPLIED + 1))
done <<< "$PARENT_MIGRATIONS"
[ "$APPLIED" -gt 0 ] || fail "parent" "no parent migration applied"
ok "$APPLIED parent migrations applied from the pinned commit"

# --------------------------------------------------------------------------- parent dataset
echo "==> staging a populated parent-format dataset"
psql_db -q <<SQL
INSERT INTO "Company" ("companyId", "name", "updatedAt") VALUES
  ('$COMPANY_A', 'Cutover rehearsal tenant A', '2026-02-01T00:00:00.000Z'),
  ('$COMPANY_B', 'Cutover rehearsal tenant B', '2026-02-01T00:00:00.000Z');

-- One case per history under test. The operator-owned web-chat case records a transfer before the
-- cutover, so nothing may be classified from the current owner. createdAt is the instant the
-- opening delivery arrived; it is the only thing the classification may read off the case.
INSERT INTO "ServiceCase" (
  "caseId", "companyId", "status", "workflow", "requestSummary", "primaryChannel",
  "ownerKind", "ownerId", "ownerClaimedAt", "claimVersion", "verificationId", "verificationStatus",
  "verificationExpiresAt", "lastStepId", "lastStep", "lastStepRecordedAt", "createdAt", "updatedAt"
) VALUES
  ('$CASE_WEB_OK', '$COMPANY_A', 'open', 'update_booking', 'Move my booking', 'web_chat',
   'operator', '$OPERATOR_ID', '2026-02-01T11:00:00.000Z', 2,
   '11111111-1111-4111-8111-000000000901', 'succeeded', '2026-02-20T00:00:00.000Z',
   'outcome_confirmed', 'outcome_confirmed', '2026-02-01T10:30:00.000Z',
   '2026-02-01T10:00:00.000Z', '2026-02-01T11:00:00.000Z'),
  ('$CASE_EMAIL_OK', '$COMPANY_A', 'open', 'update_booking', 'Email request', 'email',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-000000000902', 'succeeded', '2026-02-20T00:00:00.000Z',
   'request_opened', 'request_opened', '2026-02-02T09:00:00.000Z',
   '2026-02-02T09:00:00.000Z', '2026-02-02T09:00:00.000Z'),
  ('$CASE_SMS_OK', '$COMPANY_A', 'awaiting_backend', 'update_booking', 'SMS request', 'sms',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-000000000903', 'succeeded', '2026-02-20T00:00:00.000Z',
   'outcome_confirmed', 'outcome_confirmed', '2026-02-03T09:30:00.000Z',
   '2026-02-03T09:00:00.000Z', '2026-02-03T09:30:00.000Z'),
  ('$CASE_VOICE_OK', '$COMPANY_A', 'open', 'update_booking', 'Voice request', 'voice',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-000000000904', 'pending', '2026-02-20T00:00:00.000Z',
   'request_opened', 'request_opened', '2026-02-04T09:00:00.000Z',
   '2026-02-04T09:00:00.000Z', '2026-02-04T09:00:00.000Z'),
  ('$CASE_WA_OK', '$COMPANY_A', 'open', 'update_booking', 'WhatsApp request', 'whatsapp',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-000000000905', 'pending', '2026-02-20T00:00:00.000Z',
   'request_opened', 'request_opened', '2026-02-05T09:00:00.000Z',
   '2026-02-05T09:00:00.000Z', '2026-02-05T09:00:00.000Z'),
  ('$CASE_SMS_NAKED', '$COMPANY_A', 'open', 'update_booking', 'SMS request, confirmation only', 'sms',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-000000000906', 'succeeded', '2026-02-20T00:00:00.000Z',
   'outcome_confirmed', 'outcome_confirmed', '2026-02-06T09:20:00.000Z',
   '2026-02-06T09:00:00.000Z', '2026-02-06T09:20:00.000Z'),
  ('$CASE_VOICE_BAD', '$COMPANY_A', 'open', 'update_booking', 'Voice request, late delivery', 'voice',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-000000000907', 'pending', '2026-02-20T00:00:00.000Z',
   'request_opened', 'request_opened', '2026-02-07T09:00:00.000Z',
   '2026-02-07T09:00:00.000Z', '2026-02-07T09:00:00.000Z'),
  ('$CASE_WA_BAD', '$COMPANY_A', 'open', 'update_booking', 'WhatsApp request, two bindings', 'whatsapp',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-000000000908', 'pending', '2026-02-20T00:00:00.000Z',
   'request_opened', 'request_opened', '2026-02-08T09:00:00.000Z',
   '2026-02-08T09:00:00.000Z', '2026-02-08T09:00:00.000Z'),
  ('$CASE_WEB_NOGUARD', '$COMPANY_A', 'open', 'update_booking', 'Web request without intake chain', 'web_chat',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-000000000909', 'pending', '2026-02-20T00:00:00.000Z',
   'request_opened', 'request_opened', '2026-02-09T09:00:00.000Z',
   '2026-02-09T09:00:00.000Z', '2026-02-09T09:00:00.000Z'),
  ('$CASE_WEB_WRONGPREV', '$COMPANY_A', 'open', 'update_booking', 'Web request, wrong previous decision', 'web_chat',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-00000000090a', 'pending', '2026-02-20T00:00:00.000Z',
   'request_opened', 'request_opened', '2026-02-10T09:00:00.000Z',
   '2026-02-10T09:00:00.000Z', '2026-02-10T09:00:00.000Z'),
  ('$CASE_WEB_NODELIVERY', '$COMPANY_A', 'open', 'update_booking', 'Web request without its delivery', 'web_chat',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-00000000090b', 'pending', '2026-02-20T00:00:00.000Z',
   'request_opened', 'request_opened', '2026-02-11T09:00:00.000Z',
   '2026-02-11T09:00:00.000Z', '2026-02-11T09:00:00.000Z'),
  ('$CASE_NO_PARTICIPANT', '$COMPANY_A', 'open', 'update_booking', 'Orphan case', 'email',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-00000000090c', 'pending', '2026-02-20T00:00:00.000Z',
   'request_opened', 'request_opened', '2026-02-12T09:00:00.000Z',
   '2026-02-12T09:00:00.000Z', '2026-02-12T09:00:00.000Z'),
  ('$CASE_OTHER_TENANT', '$COMPANY_B', 'open', 'update_booking', 'Other tenant request', 'web_chat',
   'automation', NULL, NULL, 1,
   '11111111-1111-4111-8111-00000000090d', 'pending', '2026-02-20T00:00:00.000Z',
   'request_opened', 'request_opened', '2026-02-13T09:00:00.000Z',
   '2026-02-13T09:00:00.000Z', '2026-02-13T09:00:00.000Z');

-- Original customer bindings. The WhatsApp case is deliberately given two, which is the conflict
-- the classification has to refuse; the orphan case is given none.
INSERT INTO "CaseParticipant" ("participantId", "companyId", "caseId", "role", "channel", "address") VALUES
  ('21111111-1111-4111-8111-000000000201', '$COMPANY_A', '$CASE_WEB_OK', 'customer', 'web_chat', 'web-chat:session-a'),
  ('21111111-1111-4111-8111-000000000202', '$COMPANY_A', '$CASE_EMAIL_OK', 'customer', 'email', 'customer@example.test'),
  ('21111111-1111-4111-8111-000000000203', '$COMPANY_A', '$CASE_SMS_OK', 'customer', 'sms', '+61400000001'),
  ('21111111-1111-4111-8111-000000000204', '$COMPANY_A', '$CASE_VOICE_OK', 'customer', 'voice', '+61400000002'),
  ('21111111-1111-4111-8111-000000000205', '$COMPANY_A', '$CASE_WA_OK', 'customer', 'whatsapp', '+61400000003'),
  ('21111111-1111-4111-8111-000000000206', '$COMPANY_A', '$CASE_SMS_NAKED', 'customer', 'sms', '+61400000004'),
  ('21111111-1111-4111-8111-000000000207', '$COMPANY_A', '$CASE_VOICE_BAD', 'customer', 'voice', '+61400000005'),
  ('21111111-1111-4111-8111-000000000208', '$COMPANY_A', '$CASE_WA_BAD', 'customer', 'whatsapp', '+61400000006'),
  ('21111111-1111-4111-8111-000000000209', '$COMPANY_A', '$CASE_WA_BAD', 'customer', 'whatsapp', '+61400000007'),
  ('21111111-1111-4111-8111-00000000020a', '$COMPANY_A', '$CASE_WEB_NOGUARD', 'customer', 'web_chat', 'web-chat:session-b'),
  ('21111111-1111-4111-8111-00000000020b', '$COMPANY_A', '$CASE_WEB_WRONGPREV', 'customer', 'web_chat', 'web-chat:session-c'),
  ('21111111-1111-4111-8111-00000000020c', '$COMPANY_A', '$CASE_WEB_NODELIVERY', 'customer', 'web_chat', 'web-chat:session-d'),
  ('21111111-1111-4111-8111-00000000020d', '$COMPANY_B', '$CASE_OTHER_TENANT', 'customer', 'web_chat', 'web-chat:session-e');

-- Authenticated inbound messages. The ambiguous voice case's delivery arrives five minutes after
-- its case was created, which is a compatible-looking history without proof.
INSERT INTO "CaseMessage" (
  "messageId", "companyId", "caseId", "direction", "channel", "address", "deliveryId",
  "deliveryProvider", "deliveryAuthenticated", "deliveryAttempts", "receivedAt", "contentKind",
  "text", "createdAt"
) VALUES
  ('$MSG_WEB_OK', '$COMPANY_A', '$CASE_WEB_OK', 'inbound', 'web_chat', 'web-chat:session-a',
   'delivery-web-ok', 'fixture', true, 1, '2026-02-01T10:00:00.000Z', 'text', 'Please move my booking', '2026-02-01T10:00:00.000Z'),
  ('$MSG_EMAIL_OK', '$COMPANY_A', '$CASE_EMAIL_OK', 'inbound', 'email', 'customer@example.test',
   'delivery-email-ok', 'fixture', true, 1, '2026-02-02T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-02T09:00:00.000Z'),
  ('$MSG_SMS_OK', '$COMPANY_A', '$CASE_SMS_OK', 'inbound', 'sms', '+61400000001',
   'delivery-sms-ok', 'fixture', true, 1, '2026-02-03T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-03T09:00:00.000Z'),
  ('$MSG_VOICE_OK', '$COMPANY_A', '$CASE_VOICE_OK', 'inbound', 'voice', '+61400000002',
   'delivery-voice-ok', 'fixture', true, 1, '2026-02-04T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-04T09:00:00.000Z'),
  ('$MSG_WA_OK', '$COMPANY_A', '$CASE_WA_OK', 'inbound', 'whatsapp', '+61400000003',
   'delivery-wa-ok', 'fixture', true, 1, '2026-02-05T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-05T09:00:00.000Z'),
  ('$MSG_SMS_NAKED', '$COMPANY_A', '$CASE_SMS_NAKED', 'inbound', 'sms', '+61400000004',
   'delivery-sms-naked', 'fixture', true, 1, '2026-02-06T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-06T09:00:00.000Z'),
  ('$MSG_VOICE_BAD', '$COMPANY_A', '$CASE_VOICE_BAD', 'inbound', 'voice', '+61400000005',
   'delivery-voice-bad', 'fixture', true, 1, '2026-02-07T09:05:00.000Z', 'text', 'Please move my booking', '2026-02-07T09:05:00.000Z'),
  ('$MSG_WA_BAD', '$COMPANY_A', '$CASE_WA_BAD', 'inbound', 'whatsapp', '+61400000006',
   'delivery-wa-bad', 'fixture', true, 1, '2026-02-08T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-08T09:00:00.000Z'),
  ('$MSG_WEB_NOGUARD', '$COMPANY_A', '$CASE_WEB_NOGUARD', 'inbound', 'web_chat', 'web-chat:session-b',
   'delivery-web-noguard', 'fixture', true, 1, '2026-02-09T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-09T09:00:00.000Z'),
  ('$MSG_WEB_WRONGPREV', '$COMPANY_A', '$CASE_WEB_WRONGPREV', 'inbound', 'web_chat', 'web-chat:session-c',
   'delivery-web-wrongprev', 'fixture', true, 1, '2026-02-10T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-10T09:00:00.000Z'),
  ('$MSG_WEB_NODELIVERY', '$COMPANY_A', '$CASE_WEB_NODELIVERY', 'inbound', 'web_chat', 'web-chat:session-d',
   'delivery-web-nodelivery', 'fixture', true, 1, '2026-02-11T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-11T09:00:00.000Z'),
  ('$MSG_NO_PARTICIPANT', '$COMPANY_A', '$CASE_NO_PARTICIPANT', 'inbound', 'email', 'orphan@example.test',
   'delivery-orphan', 'fixture', true, 1, '2026-02-12T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-12T09:00:00.000Z'),
  ('$MSG_OTHER_TENANT', '$COMPANY_B', '$CASE_OTHER_TENANT', 'inbound', 'web_chat', 'web-chat:session-e',
   'delivery-other-tenant', 'fixture', true, 1, '2026-02-13T09:00:00.000Z', 'text', 'Please move my booking', '2026-02-13T09:00:00.000Z');

-- The deliveries themselves, in the parent's own shape: one row per authenticated inbound, keyed
-- by tenant, channel, endpoint, address and provider id, agreeing with its message on the message,
-- the channel, the address, the delivery id and the receive instant. The web-chat history without
-- a delivery is deliberately missing its row: a message that still carries the delivery fields is
-- not proof that the carrier was ever recorded.
INSERT INTO "InboundDelivery" (
  "companyId", "channel", "address", "deliveryId", "messageId", "receivedAt", "firstReceivedAt"
) VALUES
  ('$COMPANY_A', 'web_chat', 'web-chat:session-a', 'delivery-web-ok', '$MSG_WEB_OK',
   '2026-02-01T10:00:00.000Z', '2026-02-01T10:00:00.000Z'),
  ('$COMPANY_A', 'email', 'customer@example.test', 'delivery-email-ok', '$MSG_EMAIL_OK',
   '2026-02-02T09:00:00.000Z', '2026-02-02T09:00:00.000Z'),
  ('$COMPANY_A', 'sms', '+61400000001', 'delivery-sms-ok', '$MSG_SMS_OK',
   '2026-02-03T09:00:00.000Z', '2026-02-03T09:00:00.000Z'),
  ('$COMPANY_A', 'voice', '+61400000002', 'delivery-voice-ok', '$MSG_VOICE_OK',
   '2026-02-04T09:00:00.000Z', '2026-02-04T09:00:00.000Z'),
  ('$COMPANY_A', 'whatsapp', '+61400000003', 'delivery-wa-ok', '$MSG_WA_OK',
   '2026-02-05T09:00:00.000Z', '2026-02-05T09:00:00.000Z'),
  ('$COMPANY_A', 'sms', '+61400000004', 'delivery-sms-naked', '$MSG_SMS_NAKED',
   '2026-02-06T09:00:00.000Z', '2026-02-06T09:00:00.000Z'),
  ('$COMPANY_A', 'voice', '+61400000005', 'delivery-voice-bad', '$MSG_VOICE_BAD',
   '2026-02-07T09:05:00.000Z', '2026-02-07T09:05:00.000Z'),
  ('$COMPANY_A', 'whatsapp', '+61400000006', 'delivery-wa-bad', '$MSG_WA_BAD',
   '2026-02-08T09:00:00.000Z', '2026-02-08T09:00:00.000Z'),
  ('$COMPANY_A', 'web_chat', 'web-chat:session-b', 'delivery-web-noguard', '$MSG_WEB_NOGUARD',
   '2026-02-09T09:00:00.000Z', '2026-02-09T09:00:00.000Z'),
  ('$COMPANY_A', 'web_chat', 'web-chat:session-c', 'delivery-web-wrongprev', '$MSG_WEB_WRONGPREV',
   '2026-02-10T09:00:00.000Z', '2026-02-10T09:00:00.000Z'),
  ('$COMPANY_A', 'email', 'orphan@example.test', 'delivery-orphan', '$MSG_NO_PARTICIPANT',
   '2026-02-12T09:00:00.000Z', '2026-02-12T09:00:00.000Z'),
  ('$COMPANY_B', 'web_chat', 'web-chat:session-e', 'delivery-other-tenant', '$MSG_OTHER_TENANT',
   '2026-02-13T09:00:00.000Z', '2026-02-13T09:00:00.000Z');

-- Intake decisions, attached to the inbound they admitted and carrying the channel they admitted it
-- on. The web-chat and WhatsApp histories have the chain the gateway writes: the previous decision
-- plus the opening decision that names it. The ambiguous histories have one piece of it: a decision
-- with no previous decision, a previous decision that admitted a different message, or a
-- valid-looking chain whose delivery row is missing.
INSERT INTO "GuardDecisionRecord" (
  "decisionId", "companyId", "logicalRequestId", "evaluationSequence", "stage", "direction",
  "channel", "actorKind", "caseId", "messageId", "previousDecisionId", "settingsRevision",
  "rulesetRelease", "outcome", "reasonCodes", "checkedRules", "matchCounts", "occurredAt"
) VALUES
  ('$DECISION_WEB_PREV', '$COMPANY_A', '31111111-1111-4111-8111-000000000001', 1, 'intake', 'inbound',
   'web_chat', 'customer', NULL, '$MSG_WEB_OK', NULL, 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-01T10:00:00.000Z'),
  ('$DECISION_WEB_INTAKE', '$COMPANY_A', '31111111-1111-4111-8111-000000000001', 2, 'intake', 'inbound',
   'web_chat', 'customer', '$CASE_WEB_OK', '$MSG_WEB_OK', '$DECISION_WEB_PREV', 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-01T10:00:00.100Z'),
  ('$DECISION_WA_PREV', '$COMPANY_A', '31111111-1111-4111-8111-000000000002', 1, 'intake', 'inbound',
   'whatsapp', 'customer', '$CASE_WA_OK', '$MSG_WA_OK', NULL, 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-05T09:00:00.000Z'),
  ('$DECISION_WA_INTAKE', '$COMPANY_A', '31111111-1111-4111-8111-000000000002', 2, 'intake', 'inbound',
   'whatsapp', 'customer', '$CASE_WA_OK', '$MSG_WA_OK', '$DECISION_WA_PREV', 1, 'release-1', 'redact', '{pii_phone}', '{pii_phone}', '[]', '2026-02-05T09:00:00.100Z'),
  ('$DECISION_WA_BAD_PREV', '$COMPANY_A', '31111111-1111-4111-8111-000000000003', 1, 'intake', 'inbound',
   'whatsapp', 'customer', NULL, '$MSG_WA_BAD', NULL, 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-08T09:00:00.000Z'),
  ('$DECISION_WA_BAD_INTAKE', '$COMPANY_A', '31111111-1111-4111-8111-000000000003', 2, 'intake', 'inbound',
   'whatsapp', 'customer', '$CASE_WA_BAD', '$MSG_WA_BAD', '$DECISION_WA_BAD_PREV', 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-08T09:00:00.100Z'),
  ('$DECISION_VOICE_BAD_PREV', '$COMPANY_A', '31111111-1111-4111-8111-000000000004', 1, 'intake', 'inbound',
   'voice', 'customer', NULL, '$MSG_VOICE_BAD', NULL, 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-07T09:05:00.000Z'),
  ('$DECISION_VOICE_BAD_INTAKE', '$COMPANY_A', '31111111-1111-4111-8111-000000000004', 2, 'intake', 'inbound',
   'voice', 'customer', '$CASE_VOICE_BAD', '$MSG_VOICE_BAD', '$DECISION_VOICE_BAD_PREV', 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-07T09:05:00.100Z'),
  ('$DECISION_NOGUARD_INTAKE', '$COMPANY_A', '31111111-1111-4111-8111-000000000005', 1, 'intake', 'inbound',
   'web_chat', 'customer', '$CASE_WEB_NOGUARD', '$MSG_WEB_NOGUARD', NULL, 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-09T09:00:00.100Z'),
  ('$DECISION_WRONG_PREV', '$COMPANY_A', '31111111-1111-4111-8111-000000000006', 1, 'intake', 'inbound',
   'web_chat', 'customer', NULL, '$MSG_WEB_NOGUARD', NULL, 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-10T09:00:00.000Z'),
  ('$DECISION_WRONG_INTAKE', '$COMPANY_A', '31111111-1111-4111-8111-000000000006', 2, 'intake', 'inbound',
   'web_chat', 'customer', '$CASE_WEB_WRONGPREV', '$MSG_WEB_WRONGPREV', '$DECISION_WRONG_PREV', 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-10T09:00:00.100Z'),
  ('$DECISION_NODELIVERY_PREV', '$COMPANY_A', '31111111-1111-4111-8111-000000000007', 1, 'intake', 'inbound',
   'web_chat', 'customer', NULL, '$MSG_WEB_NODELIVERY', NULL, 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-11T09:00:00.000Z'),
  ('$DECISION_NODELIVERY_INTAKE', '$COMPANY_A', '31111111-1111-4111-8111-000000000007', 2, 'intake', 'inbound',
   'web_chat', 'customer', '$CASE_WEB_NODELIVERY', '$MSG_WEB_NODELIVERY', '$DECISION_NODELIVERY_PREV', 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-11T09:00:00.100Z'),
  ('$DECISION_OTHER_PREV', '$COMPANY_B', '31111111-1111-4111-8111-0000000000b1', 1, 'intake', 'inbound',
   'web_chat', 'customer', NULL, '$MSG_OTHER_TENANT', NULL, 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-13T09:00:00.000Z'),
  ('$DECISION_OTHER_INTAKE', '$COMPANY_B', '31111111-1111-4111-8111-0000000000b1', 2, 'intake', 'inbound',
   'web_chat', 'customer', '$CASE_OTHER_TENANT', '$MSG_OTHER_TENANT', '$DECISION_OTHER_PREV', 1, 'release-1', 'allow', '{allowed}', '{allowed}', '[]', '2026-02-13T09:00:00.100Z');

-- Case-scoped audit evidence. The email, SMS, naked-confirmation and voice cases carry the opening
-- message_received audit the other proof path reads, naming the message and the channel at the
-- instant the case was opened. The SMS case also carries the positive backend result for the
-- operation it confirmed, and a late event naming the right message at the wrong instant.
INSERT INTO "AuditEventRecord" ("eventId", "companyId", "caseId", "occurredAt", "kind", "operationId", "details") VALUES
  ('$EVENT_EMAIL_OPEN', '$COMPANY_A', '$CASE_EMAIL_OK', '2026-02-02T09:00:00.000Z', 'message_received', NULL,
   '{"messageId":"$MSG_EMAIL_OK","channel":"email"}'),
  ('$EVENT_SMS_OPEN', '$COMPANY_A', '$CASE_SMS_OK', '2026-02-03T09:00:00.000Z', 'message_received', NULL,
   '{"messageId":"$MSG_SMS_OK","channel":"sms"}'),
  ('$EVENT_SMS_LATE', '$COMPANY_A', '$CASE_SMS_OK', '2026-02-03T09:00:00.500Z', 'message_received', NULL,
   '{"messageId":"$MSG_SMS_OK","channel":"sms"}'),
  ('$EVENT_SMS_RESULT', '$COMPANY_A', '$CASE_SMS_OK', '2026-02-03T09:12:00.000Z', 'operation_result_recorded', '$OPERATION_SMS',
   '{"status":"confirmed","externalReference":"SYNTH-REF-1"}'),
  ('$EVENT_VOICE_OPEN', '$COMPANY_A', '$CASE_VOICE_OK', '2026-02-04T09:00:00.000Z', 'message_received', NULL,
   '{"messageId":"$MSG_VOICE_OK","channel":"voice"}'),
  ('$EVENT_NAKED_OPEN', '$COMPANY_A', '$CASE_SMS_NAKED', '2026-02-06T09:00:00.000Z', 'message_received', NULL,
   '{"messageId":"$MSG_SMS_NAKED","channel":"sms"}'),
  ('$EVENT_NAKED_MISMATCH', '$COMPANY_A', '$CASE_SMS_NAKED', '2026-02-06T09:12:00.000Z', 'operation_result_recorded', '$OPERATION_NAKED',
   '{"status":"confirmed","externalReference":"SYNTH-REF-OTHER"}');

-- The confirmed chain a non-web booking capability has to be proven from: the proposal, the
-- customer's confirmation of it on the opening channel, the confirmed operation with its backend
-- reference, and the positive result event above. The naked-confirmation case has the same shape
-- except that its result event carries a different reference, so its confirmation proves nothing.
INSERT INTO "ActionProposalRecord" (
  "proposalId", "companyId", "caseId", "workflow", "action", "proposedByKind", "proposedAt",
  "parameters", "parametersDigest", "status", "confirmationId"
) VALUES
  ('$PROPOSAL_SMS', '$COMPANY_A', '$CASE_SMS_OK', 'update_booking', 'booking.update', 'automation', '2026-02-03T09:10:00.000Z', '{"bookingId":"SYNTH-1"}', '$DIGEST', 'confirmed', '$CONFIRMATION_SMS'),
  ('$PROPOSAL_NAKED', '$COMPANY_A', '$CASE_SMS_NAKED', 'update_booking', 'booking.update', 'automation', '2026-02-06T09:10:00.000Z', '{"bookingId":"SYNTH-2"}', '$DIGEST', 'confirmed', '$CONFIRMATION_NAKED'),
  ('$PROPOSAL_VOICE', '$COMPANY_A', '$CASE_VOICE_BAD', 'update_booking', 'booking.update', 'automation', '2026-02-07T09:10:00.000Z', '{"bookingId":"SYNTH-3"}', '$DIGEST', 'proposed', NULL),
  ('$PROPOSAL_WA', '$COMPANY_A', '$CASE_WA_BAD', 'update_booking', 'booking.update', 'automation', '2026-02-08T09:10:00.000Z', '{"bookingId":"SYNTH-4"}', '$DIGEST', 'proposed', NULL),
  ('$PROPOSAL_NOGUARD', '$COMPANY_A', '$CASE_WEB_NOGUARD', 'update_booking', 'booking.update', 'automation', '2026-02-09T09:10:00.000Z', '{"bookingId":"SYNTH-5"}', '$DIGEST', 'proposed', NULL);

INSERT INTO "ConfirmationRecord" (
  "confirmationId", "companyId", "caseId", "proposalId", "parametersDigest", "confirmedByActorId",
  "confirmedByKind", "confirmedAt", "channel", "materialEffects"
) VALUES
  ('$CONFIRMATION_SMS', '$COMPANY_A', '$CASE_SMS_OK', '$PROPOSAL_SMS', '$DIGEST', '$OPERATOR_ID',
   'customer', '2026-02-03T09:05:00.000Z', 'sms', '[]'),
  ('$CONFIRMATION_NAKED', '$COMPANY_A', '$CASE_SMS_NAKED', '$PROPOSAL_NAKED', '$DIGEST', '$OPERATOR_ID',
   'customer', '2026-02-06T09:05:00.000Z', 'sms', '[]');

-- Effects staged before the cutover: the two settled ones on the SMS histories, a pending effect on
-- the ambiguous voice case, an in-flight one on the ambiguous WhatsApp case and an unknown one on
-- the ambiguous web-chat case.
INSERT INTO "Operation" (
  "operationId", "companyId", "caseId", "proposalId", "action", "parametersDigest", "operationKey",
  "requestedAt", "status", "statusDetail", "externalReference", "connectorId",
  "connectorIdempotentWrite", "connectorLookupSupported", "updatedAt"
) VALUES
  ('$OPERATION_SMS', '$COMPANY_A', '$CASE_SMS_OK', '$PROPOSAL_SMS', 'booking.update', '$DIGEST', 'cutover-sms-operation', '2026-02-03T09:11:00.000Z', 'confirmed', 'dispatched', 'SYNTH-REF-1', 'fixture-connector', true, true, '2026-02-03T09:12:00.000Z'),
  ('$OPERATION_NAKED', '$COMPANY_A', '$CASE_SMS_NAKED', '$PROPOSAL_NAKED', 'booking.update', '$DIGEST', 'cutover-naked-operation', '2026-02-06T09:11:00.000Z', 'confirmed', 'dispatched', 'SYNTH-REF-2', 'fixture-connector', true, true, '2026-02-06T09:12:00.000Z'),
  ('$OPERATION_VOICE', '$COMPANY_A', '$CASE_VOICE_BAD', '$PROPOSAL_VOICE', 'booking.update', '$DIGEST', 'cutover-voice-operation', '2026-02-07T09:11:00.000Z', 'pending', 'awaiting_dispatch', NULL, 'fixture-connector', true, true, '2026-02-07T09:11:00.000Z'),
  ('$OPERATION_WA', '$COMPANY_A', '$CASE_WA_BAD', '$PROPOSAL_WA', 'booking.update', '$DIGEST', 'cutover-wa-operation', '2026-02-08T09:11:00.000Z', 'in_flight', 'dispatched', NULL, 'fixture-connector', true, true, '2026-02-08T09:11:00.000Z'),
  ('$OPERATION_NOGUARD', '$COMPANY_A', '$CASE_WEB_NOGUARD', '$PROPOSAL_NOGUARD', 'booking.update', '$DIGEST', 'cutover-noguard-operation', '2026-02-09T09:11:00.000Z', 'unknown', 'timeout_after_write', NULL, 'fixture-connector', true, true, '2026-02-09T09:11:00.000Z');
SQL

BASELINE_COUNTS="13,13,13,12,15,5,2,5,7,2"
BASELINE="$(scope_counts)"
[ "$BASELINE" = "$BASELINE_COUNTS" ] \
  || fail "seed" "the parent dataset is not the one this rehearsal stages: $BASELINE"
ok "parent-format dataset staged (13 cases, 13 participants, 13 messages, 12 deliveries, 15 decisions, 5 proposals, 2 confirmations, 5 operations, 7 audit events)"

# --------------------------------------------------------------------------- the prior role
echo "==> rehearsing the operator half: the pre-cutover role, its parent grants, and their removal"
psql_db -q <<SQL
CREATE ROLE $OLD_WRITER_ROLE LOGIN PASSWORD 'rehearsal-only';
GRANT USAGE ON SCHEMA public TO $OLD_WRITER_ROLE;
GRANT SELECT, INSERT, UPDATE ON "ServiceCase", "CaseMessage", "CaseParticipant",
  "ActionProposalRecord", "Operation" TO $OLD_WRITER_ROLE;
SQL

PRIOR_GRANTS="$(scalar -c "SELECT (SELECT \"rolcanlogin\" FROM pg_roles WHERE \"rolname\" = '$OLD_WRITER_ROLE')::text
  || ',' || has_schema_privilege('$OLD_WRITER_ROLE', 'public', 'USAGE')::text
  || ',' || has_table_privilege('$OLD_WRITER_ROLE', '\"ServiceCase\"', 'INSERT')::text
  || ',' || has_table_privilege('$OLD_WRITER_ROLE', '\"CaseMessage\"', 'INSERT')::text
  || ',' || has_table_privilege('$OLD_WRITER_ROLE', '\"Operation\"', 'UPDATE')::text;")"
[ "$PRIOR_GRANTS" = "true,true,true,true,true" ] \
  || fail "prior-role" "the pre-cutover role does not hold the grants it would have had: $PRIOR_GRANTS"
ok "the role the parent release ran as logs in and holds its pre-cutover grants on the parent tables"

# It is logged in and has already written a parent-format row, still uncommitted: the connection
# that exists at the moment of the cutover.
docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$OLD_WRITER_ROLE" -d "$DB_NAME" -c "
BEGIN;
INSERT INTO \"CaseParticipant\" (\"participantId\", \"companyId\", \"caseId\", \"role\", \"channel\", \"address\")
VALUES ('21111111-1111-4111-8111-0000000002f1', '$COMPANY_A', '$CASE_EMAIL_OK', 'observer', 'email',
  'observer@example.test');
SELECT pg_sleep(180);
ROLLBACK;" >"$ROLE_SESSION_LOG" 2>&1 &
ROLE_SESSION=$!

RUNNING=0
for _ in $(seq 1 240); do
  RUNNING="$(scalar -c "SELECT count(*) FROM pg_stat_activity
    WHERE \"usename\" = '$OLD_WRITER_ROLE' AND \"query\" LIKE '%pg_sleep%';")"
  [ "$RUNNING" = "1" ] && break
  sleep 0.5
done
[ "$RUNNING" = "1" ] \
  || fail "prior-role" "the pre-cutover session never reached its write: $(tail -1 "$ROLE_SESSION_LOG" 2>/dev/null)"
ok "the pre-cutover role holds an open session with an uncommitted write on a parent table"

TERMINATED="$(scalar -c "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
  WHERE \"usename\" = '$OLD_WRITER_ROLE';")"
[ "$TERMINATED" = "1" ] || fail "prior-role" "the pre-existing connection was not terminated: $TERMINATED"
wait "$ROLE_SESSION" || true
STILL="$(scalar -c "SELECT count(*) FROM pg_stat_activity WHERE \"usename\" = '$OLD_WRITER_ROLE';")"
[ "$STILL" = "0" ] || fail "prior-role" "the pre-cutover session survived termination: $STILL"
ok "the operator terminated the pre-existing connection; its uncommitted write is gone"

# The revocation itself: the role keeps its row but loses login, schema usage and the grants.
psql_db -q <<SQL
ALTER ROLE $OLD_WRITER_ROLE NOLOGIN;
REVOKE ALL ON "ServiceCase", "CaseMessage", "CaseParticipant", "ActionProposalRecord", "Operation"
  FROM $OLD_WRITER_ROLE;
REVOKE USAGE ON SCHEMA public FROM $OLD_WRITER_ROLE;
SQL

EXCLUDED_BEFORE="$(role_exclusion_state)"
[ "$EXCLUDED_BEFORE" = "false,0,0,0,false,false" ] \
  || fail "prior-role" "the role is not excluded after NOLOGIN and REVOKE: $EXCLUDED_BEFORE"
ok "before the candidate, the role is NOLOGIN, holds no grant of its own and has no session"

# --------------------------------------------------------------------------- candidate migration
echo "==> applying the candidate migration from the worktree"
psql_db -q -f - < "$CANDIDATE_SQL"
ok "candidate migration applied over the populated parent dataset"

# --------------------------------------------------------------------------- classification
echo "==> asserting the classification each history earned"
expect_origin "web-chat history keeps the assisted booking path" \
  "$COMPANY_A" "$CASE_WEB_OK" legacy_web_chat legacy_booking proven
expect_origin "email history keeps an explicitly read-only capability" \
  "$COMPANY_A" "$CASE_EMAIL_OK" legacy_channel read_only proven
expect_origin "SMS history keeps the booking capability its confirmed chain proves" \
  "$COMPANY_A" "$CASE_SMS_OK" legacy_channel legacy_booking proven
expect_origin "voice history proven by its own opening audit keeps a read-only capability" \
  "$COMPANY_A" "$CASE_VOICE_OK" legacy_channel read_only proven
expect_origin "WhatsApp history proven by its intake chain keeps a read-only capability" \
  "$COMPANY_A" "$CASE_WA_OK" legacy_channel read_only proven
expect_origin "a customer confirmation over a disagreeing result proves no booking capability" \
  "$COMPANY_A" "$CASE_SMS_NAKED" legacy_channel read_only proven
expect_origin "voice delivery at another instant than creation is ambiguous" \
  "$COMPANY_A" "$CASE_VOICE_BAD" unproven read_only ambiguous
expect_origin "conflicting customer bindings are ambiguous" \
  "$COMPANY_A" "$CASE_WA_BAD" unproven read_only ambiguous
expect_origin "web chat whose intake decision has no previous decision is ambiguous" \
  "$COMPANY_A" "$CASE_WEB_NOGUARD" unproven read_only ambiguous
expect_origin "web chat whose previous decision admitted another message is ambiguous" \
  "$COMPANY_A" "$CASE_WEB_WRONGPREV" unproven read_only ambiguous
expect_origin "web chat whose delivery row is absent is ambiguous" \
  "$COMPANY_A" "$CASE_WEB_NODELIVERY" unproven read_only ambiguous
expect_origin "a case with no customer participant is ambiguous" \
  "$COMPANY_A" "$CASE_NO_PARTICIPANT" unproven read_only ambiguous
expect_origin "the second tenant's history is classified from its own evidence" \
  "$COMPANY_B" "$CASE_OTHER_TENANT" legacy_web_chat legacy_booking proven

COVERAGE="$(scalar -c "
SELECT (SELECT count(*) FROM \"CaseOriginRecord\")
    || ',' || (SELECT count(*) FROM \"CaseOriginRecord\" WHERE \"classification\" = 'proven')
    || ',' || (SELECT count(*) FROM \"CaseOriginRecord\"
               WHERE \"classification\" = 'proven' AND \"capability\" = 'legacy_booking')
    || ',' || (SELECT count(*) FROM \"CaseOriginRecord\" WHERE \"classification\" = 'ambiguous');")"
[ "$COVERAGE" = "13,7,3,6" ] \
  || fail "coverage" "expected 13 origins (7 proven, 3 of them booking, 6 ambiguous) and found $COVERAGE"
ok "one origin per populated case: 7 proven, 3 of which keep a booking capability, 6 ambiguous"

# The evidence each verdict was reached from, stored rather than re-derived.
expect_evidence "the web-chat history records the intake decision that admitted it" \
  "$COMPANY_A" "$CASE_WEB_OK" "$DECISION_WEB_INTAKE" 1
expect_evidence "the email history records its opening audit" \
  "$COMPANY_A" "$CASE_EMAIL_OK" "$EVENT_EMAIL_OPEN" 1
expect_evidence "the email history is proven by an audit, not by an intake chain" \
  "$COMPANY_A" "$CASE_EMAIL_OK" "$DECISION_WEB_INTAKE" 0
expect_evidence "the voice history records its opening audit" \
  "$COMPANY_A" "$CASE_VOICE_OK" "$EVENT_VOICE_OPEN" 1
expect_evidence "the WhatsApp history records the intake decision that admitted it" \
  "$COMPANY_A" "$CASE_WA_OK" "$DECISION_WA_INTAKE" 1
expect_evidence "the SMS booking history records the operation its confirmation reached" \
  "$COMPANY_A" "$CASE_SMS_OK" "$OPERATION_SMS" 1
expect_evidence "the SMS booking history records the positive result behind that reference" \
  "$COMPANY_A" "$CASE_SMS_OK" "$EVENT_SMS_RESULT" 1
expect_evidence "an event at the wrong instant is not the opening audit" \
  "$COMPANY_A" "$CASE_SMS_OK" "$EVENT_SMS_LATE" 0
expect_evidence "a confirmation whose result disagrees records no operation chain" \
  "$COMPANY_A" "$CASE_SMS_NAKED" "$OPERATION_NAKED" 0
expect_evidence "the naked confirmation's disagreeing result is not stored as proof" \
  "$COMPANY_A" "$CASE_SMS_NAKED" "$EVENT_NAKED_MISMATCH" 0
expect_evidence "the message whose delivery row is absent is recorded as what was inspected" \
  "$COMPANY_A" "$CASE_WEB_NODELIVERY" "$MSG_WEB_NODELIVERY" 1
MISSING_DELIVERY="$(scalar -c "SELECT count(*) FROM \"InboundDelivery\" WHERE \"messageId\" = '$MSG_WEB_NODELIVERY';")"
[ "$MISSING_DELIVERY" = "0" ] \
  || fail "delivery" "the delivery ledger has a row for the absent-delivery message: $MISSING_DELIVERY"
ok "the ledger holds no delivery row for that message, so the inspected inbound still proves nothing"
expect_evidence "the valid-looking chain of the absent-delivery history is still recorded" \
  "$COMPANY_A" "$CASE_WEB_NODELIVERY" "$DECISION_NODELIVERY_INTAKE" 1
expect_evidence "a previous decision that admitted another message is not chain evidence" \
  "$COMPANY_A" "$CASE_WEB_WRONGPREV" "$DECISION_WRONG_INTAKE" 0
expect_evidence "the delivery of the ambiguous voice history is recorded as what was judged" \
  "$COMPANY_A" "$CASE_VOICE_BAD" "$MSG_VOICE_BAD" 1

EVIDENCE_TOTAL="$(scalar -c "SELECT count(*) FROM \"CaseOriginEvidence\";")"
[ "$EVIDENCE_TOTAL" = "37" ] || fail "evidence" "expected 37 stored evidence references and found $EVIDENCE_TOTAL"
SMS_EVIDENCE="$(case_evidence "$COMPANY_A" "$CASE_SMS_OK")"
NAKED_EVIDENCE="$(case_evidence "$COMPANY_A" "$CASE_SMS_NAKED")"
ORPHAN_EVIDENCE="$(case_evidence "$COMPANY_A" "$CASE_NO_PARTICIPANT")"
[ "$SMS_EVIDENCE" = "5" ] || fail "evidence" "the proven booking history has $SMS_EVIDENCE evidence rows, not 5"
[ "$NAKED_EVIDENCE" = "3" ] || fail "evidence" "the naked-confirmation history has $NAKED_EVIDENCE evidence rows, not 3"
[ "$ORPHAN_EVIDENCE" = "1" ] || fail "evidence" "the orphan history has $ORPHAN_EVIDENCE evidence rows, not 1"
ok "$EVIDENCE_TOTAL immutable evidence references recorded, including the evidence behind each refusal"

# --------------------------------------------------------------------------- quarantine
CASE_FENCES="$(scalar -c "SELECT count(*) FROM \"CaseOriginQuarantine\" WHERE \"purpose\" = 'cutover' AND \"targetKey\" = 'case';")"
[ "$CASE_FENCES" = "6" ] || fail "quarantine" "expected one case-level refusal per ambiguous case, found $CASE_FENCES"
QUEUED_FENCES="$(scalar -c "SELECT count(*) FROM \"CaseOriginQuarantine\" WHERE \"purpose\" = 'cutover' AND \"targetKey\" <> 'case';")"
[ "$QUEUED_FENCES" = "3" ] || fail "quarantine" "expected the three open effects to be fenced, found $QUEUED_FENCES"
SETTLED_FENCED="$(scalar -c "SELECT count(*) FROM \"CaseOriginQuarantine\"
  WHERE \"operationId\" IN ('$OPERATION_SMS', '$OPERATION_NAKED');")"
[ "$SETTLED_FENCED" = "0" ] || fail "quarantine" "a settled effect was fenced: $SETTLED_FENCED"
ok "ambiguous histories and their queued, in-flight and unknown effects are quarantined (9 refusals)"

HISTORICAL="$(scope_counts)"
[ "$HISTORICAL" = "$BASELINE_COUNTS" ] || fail "history" "the migration changed historical rows: $HISTORICAL"
ok "historical rows, their links and the settled external references are untouched"

# --------------------------------------------------------------------------- the barrier
echo "==> asserting the barrier a writer that never reads a flag still meets"

expect_refusal "a case cannot commit without a durable origin" 'durable origin' "
BEGIN;
INSERT INTO \"ServiceCase\" (\"caseId\", \"companyId\", \"workflow\", \"requestSummary\", \"primaryChannel\",
  \"verificationId\", \"verificationStatus\", \"verificationExpiresAt\", \"lastStepId\", \"lastStep\",
  \"lastStepRecordedAt\", \"createdAt\", \"updatedAt\")
VALUES ('$CASE_NO_ORIGIN', '$COMPANY_A', 'update_booking', 'old writer case', 'web_chat',
  '11111111-1111-4111-8111-000000000921', 'pending', '2026-03-01T00:00:00.000Z', 'request_opened',
  'request_opened', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z');
COMMIT;"

expect_refusal "a proven origin cannot commit without its evidence" 'must commit with its evidence' "
BEGIN;
INSERT INTO \"ServiceCase\" (\"caseId\", \"companyId\", \"workflow\", \"requestSummary\", \"primaryChannel\",
  \"verificationId\", \"verificationStatus\", \"verificationExpiresAt\", \"lastStepId\", \"lastStep\",
  \"lastStepRecordedAt\", \"createdAt\", \"updatedAt\")
VALUES ('$CASE_NO_EVIDENCE', '$COMPANY_A', 'update_booking', 'unevidenced origin', 'web_chat',
  '11111111-1111-4111-8111-000000000922', 'pending', '2026-03-01T00:00:00.000Z', 'request_opened',
  'request_opened', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z');
INSERT INTO \"CaseOriginRecord\" (\"companyId\", \"caseId\", \"origin\", \"capability\", \"classification\",
  \"writerGeneration\", \"classifiedAt\", \"updatedAt\")
VALUES ('$COMPANY_A', '$CASE_NO_EVIDENCE', 'legacy_channel', 'read_only', 'proven', 2, now(), now());
COMMIT;"

expect_refusal "an out-of-date writer cannot record an origin" 'below the cutover minimum' "
INSERT INTO \"CaseOriginRecord\" (\"companyId\", \"caseId\", \"origin\", \"capability\", \"classification\",
  \"writerGeneration\", \"classifiedAt\", \"updatedAt\")
VALUES ('$COMPANY_A', '$CASE_WEB_OK', 'legacy_channel', 'read_only', 'proven', 1, now(), now());"

# The refusals below are about the value, not about updates being impossible: the only column a
# later write may carry is updatedAt, so an untouched writer's no-op write still commits.
psql_db -q -c "
UPDATE \"CaseOriginRecord\" SET \"updatedAt\" = \"updatedAt\"
WHERE \"companyId\" = '$COMPANY_A' AND \"caseId\" = '$CASE_WEB_OK';"
ok "an origin row still accepts the no-op write an untouched writer sends"

expect_refusal "a proven origin cannot be widened" 'immutable once it is written' "
UPDATE \"CaseOriginRecord\" SET \"capability\" = 'legacy_booking'
WHERE \"companyId\" = '$COMPANY_A' AND \"caseId\" = '$CASE_EMAIL_OK';"

expect_refusal "a proven origin cannot be rewritten" 'immutable once it is written' "
UPDATE \"CaseOriginRecord\" SET \"origin\" = 'legacy_channel'
WHERE \"companyId\" = '$COMPANY_A' AND \"caseId\" = '$CASE_WEB_OK';"

expect_refusal "an ambiguous origin cannot be reclassified" 'immutable once it is written' "
UPDATE \"CaseOriginRecord\" SET \"classification\" = 'proven'
WHERE \"companyId\" = '$COMPANY_A' AND \"caseId\" = '$CASE_WEB_NOGUARD';"

expect_refusal "an origin cannot be moved onto another case" 'immutable once it is written' "
UPDATE \"CaseOriginRecord\" SET \"caseId\" = '$CASE_EMAIL_OK'
WHERE \"companyId\" = '$COMPANY_A' AND \"caseId\" = '$CASE_WEB_OK';"

expect_refusal "an origin cannot be deleted" 'can never be deleted' "
DELETE FROM \"CaseOriginRecord\" WHERE \"companyId\" = '$COMPANY_A' AND \"caseId\" = '$CASE_NO_PARTICIPANT';"

expect_refusal "the cutover generation cannot be lowered" 'may only rise' "
UPDATE \"CaseOriginPolicy\" SET \"minimumWriterGeneration\" = 1 WHERE \"policyId\" = 'case_origin';"

expect_refusal "evidence is append-only" 'append-only' "
DELETE FROM \"CaseOriginEvidence\" WHERE \"companyId\" = '$COMPANY_A' AND \"caseId\" = '$CASE_WEB_OK';"

expect_refusal "a refusal is append-only" 'append-only' "
UPDATE \"CaseOriginQuarantine\" SET \"refusal\" = 'capability_exceeded' WHERE \"companyId\" = '$COMPANY_A';"

expect_refusal "a proposal on an ambiguous case is refused" 'does not permit a booking mutation' "
INSERT INTO \"ActionProposalRecord\" (\"proposalId\", \"companyId\", \"caseId\", \"workflow\", \"action\",
  \"proposedByKind\", \"proposedAt\", \"parameters\", \"parametersDigest\", \"status\")
VALUES ('11111111-1111-4111-8111-000000000511', '$COMPANY_A', '$CASE_VOICE_BAD', 'update_booking',
  'booking.update', 'automation', '2026-02-09T10:00:00.000Z', '{\"bookingId\":\"SYNTH-9\"}', '$DIGEST', 'proposed');"

expect_refusal "a new operation on an ambiguous case is refused" 'does not permit a booking mutation' "
INSERT INTO \"Operation\" (\"operationId\", \"companyId\", \"caseId\", \"proposalId\", \"action\",
  \"parametersDigest\", \"operationKey\", \"requestedAt\", \"status\", \"statusDetail\", \"connectorId\",
  \"connectorIdempotentWrite\", \"connectorLookupSupported\")
VALUES ('11111111-1111-4111-8111-000000000721', '$COMPANY_A', '$CASE_VOICE_BAD', '$PROPOSAL_VOICE',
  'booking.update', '$DIGEST', 'cutover-old-writer-operation', '2026-02-09T10:00:00.000Z', 'pending',
  'awaiting_dispatch', 'fixture-connector', true, true);"

expect_refusal "a stale effect cannot be moved to confirmed" 'does not permit a booking mutation' "
UPDATE \"Operation\" SET \"status\" = 'confirmed', \"externalReference\" = 'SYNTH-REF-STALE'
WHERE \"operationId\" = '$OPERATION_VOICE';"

# A naked customer confirmation grants nothing: the case it sits on cannot be given a proposal.
expect_refusal "a case with a bare confirmation cannot be given a proposal" 'does not permit a booking mutation' "
INSERT INTO \"ActionProposalRecord\" (\"proposalId\", \"companyId\", \"caseId\", \"workflow\", \"action\",
  \"proposedByKind\", \"proposedAt\", \"parameters\", \"parametersDigest\", \"status\")
VALUES ('11111111-1111-4111-8111-000000000512', '$COMPANY_A', '$CASE_SMS_NAKED', 'update_booking',
  'booking.update', 'automation', '2026-02-09T10:00:00.000Z', '{\"bookingId\":\"SYNTH-11\"}', '$DIGEST', 'proposed');"

# The operation keeps the case, proposal, action, key and digest it was created with, even when the
# case it would be carried onto permits a booking mutation too: the binding is refused before the
# capability is ever consulted. A settled effect on a read-only history is refused by the capability
# guard on its own, with its binding untouched.
expect_refusal "an operation cannot be rebound onto another proven booking case" \
  'keeps the case, proposal, action, key and digest' "
UPDATE \"Operation\" SET \"caseId\" = '$CASE_WEB_OK' WHERE \"operationId\" = '$OPERATION_SMS';"

expect_refusal "a settled effect on a read-only history cannot be moved" \
  'does not permit a booking mutation' "
UPDATE \"Operation\" SET \"statusDetail\" = 'reconciled' WHERE \"operationId\" = '$OPERATION_NAKED';"

# The fence is not a freeze: an outcome column on a proven booking case still moves, which is what
# the dispatch and reconciliation paths rely on.
psql_db -q -c "
UPDATE \"Operation\" SET \"statusDetail\" = 'reconciled', \"lastReconciledAt\" = '2026-03-01T12:00:00.000Z'
WHERE \"operationId\" = '$OPERATION_SMS';"
RECONCILED="$(scalar -c "SELECT \"statusDetail\" FROM \"Operation\" WHERE \"operationId\" = '$OPERATION_SMS';")"
[ "$RECONCILED" = "reconciled" ] || fail "outcome" "an outcome column on a proven booking case did not move: $RECONCILED"
ok "a proven booking case's operation outcome still moves"

# A partner-API case, recorded by the v1 writer, keeps reads and handoff and refuses every booking
# mutation. This is the case the later phases route through the gateway.
psql_db -q <<SQL
BEGIN;
INSERT INTO "ServiceCase" ("caseId", "companyId", "workflow", "requestSummary", "primaryChannel",
  "verificationId", "verificationStatus", "verificationExpiresAt", "lastStepId", "lastStep",
  "lastStepRecordedAt", "createdAt", "updatedAt")
VALUES ('$CASE_API', '$COMPANY_A', 'update_booking', 'API case', 'web_chat',
  '11111111-1111-4111-8111-000000000930', 'pending', '2026-03-01T00:00:00.000Z', 'request_opened',
  'request_opened', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z');
INSERT INTO "CaseOriginRecord" ("companyId", "caseId", "origin", "capability", "classification",
  "writerGeneration", "classifiedAt", "updatedAt")
VALUES ('$COMPANY_A', '$CASE_API', 'conversations_v1', 'read_and_handoff', 'proven', 2, now(), now());
INSERT INTO "CaseOriginEvidence" ("companyId", "caseId", "kind", "reference")
VALUES ('$COMPANY_A', '$CASE_API', 'writer_declaration', 'cutover-rehearsal');
COMMIT;
SQL
ok "a partner-API case commits with its own origin when the writer declares it"

API_STATE="$(scalar -c "SELECT \"origin\" || ',' || \"capability\" || ',' || \"classification\"
  FROM \"CaseOriginRecord\" WHERE \"companyId\" = '$COMPANY_A' AND \"caseId\" = '$CASE_API';")"
[ "$API_STATE" = "conversations_v1,read_and_handoff,proven" ] || fail "api" "the API origin is '$API_STATE'"

expect_refusal "the partner-API case cannot be given a booking proposal" 'does not permit a booking mutation' "
INSERT INTO \"ActionProposalRecord\" (\"proposalId\", \"companyId\", \"caseId\", \"workflow\", \"action\",
  \"proposedByKind\", \"proposedAt\", \"parameters\", \"parametersDigest\", \"status\")
VALUES ('11111111-1111-4111-8111-000000000513', '$COMPANY_A', '$CASE_API', 'update_booking',
  'booking.update', 'automation', '2026-03-01T10:00:00.000Z', '{\"bookingId\":\"SYNTH-10\"}', '$DIGEST', 'proposed');"

expect_refusal "the partner-API case cannot be given a confirmation" 'does not permit a booking mutation' "
INSERT INTO \"ConfirmationRecord\" (\"confirmationId\", \"companyId\", \"caseId\", \"proposalId\",
  \"parametersDigest\", \"confirmedByActorId\", \"confirmedByKind\", \"confirmedAt\", \"channel\",
  \"materialEffects\")
VALUES ('11111111-1111-4111-8111-000000000811', '$COMPANY_A', '$CASE_API', '$PROPOSAL_SMS', '$DIGEST',
  '$OPERATOR_ID', 'customer', '2026-03-01T10:05:00.000Z', 'web_chat', '[]');"

expect_refusal "the partner-API case cannot be given an approval" 'does not permit a booking mutation' "
INSERT INTO \"ApprovalRecord\" (\"approvalId\", \"companyId\", \"caseId\", \"proposalId\", \"parametersDigest\",
  \"requestedAt\", \"requestedByKind\", \"requirement\", \"status\")
VALUES ('11111111-1111-4111-8111-000000000911', '$COMPANY_A', '$CASE_API', '$PROPOSAL_SMS', '$DIGEST',
  '2026-03-01T10:00:00.000Z', 'automation', '{}', 'pending');"

# --------------------------------------------------------------------------- the raw writer
echo "==> asserting the categorical trigger with a separate, over-granted test role"
# The role the parent release ran as is already excluded and stays that way. This role exists only to
# hold what a writer that bypasses the flag would hold, so that the refusal is the database's.
psql_db -q <<SQL
CREATE ROLE $RAW_WRITER_ROLE LOGIN PASSWORD 'rehearsal-only';
GRANT USAGE ON SCHEMA public TO $RAW_WRITER_ROLE;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO $RAW_WRITER_ROLE;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO $RAW_WRITER_ROLE;
SQL

expect_role_refusal "a writer holding every table grant still cannot commit a case without an origin" \
  'durable origin' "$RAW_WRITER_ROLE" "
INSERT INTO \"ServiceCase\" (\"caseId\", \"companyId\", \"workflow\", \"requestSummary\", \"primaryChannel\",
  \"verificationId\", \"verificationStatus\", \"verificationExpiresAt\", \"lastStepId\", \"lastStep\",
  \"lastStepRecordedAt\", \"createdAt\", \"updatedAt\")
VALUES ('$CASE_RAW_WRITER', '$COMPANY_A', 'update_booking', 'raw writer case', 'web_chat',
  '11111111-1111-4111-8111-000000000940', 'pending', '2026-03-01T00:00:00.000Z', 'request_opened',
  'request_opened', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z');"

expect_role_refusal "a writer holding every table grant is refused an effect on a handoff-only case" \
  'does not permit a booking mutation' "$RAW_WRITER_ROLE" "
INSERT INTO \"Operation\" (\"operationId\", \"companyId\", \"caseId\", \"proposalId\", \"action\",
  \"parametersDigest\", \"operationKey\", \"requestedAt\", \"status\", \"statusDetail\", \"connectorId\",
  \"connectorIdempotentWrite\", \"connectorLookupSupported\")
VALUES ('11111111-1111-4111-8111-000000000731', '$COMPANY_A', '$CASE_API', '$PROPOSAL_SMS',
  'booking.update', '$DIGEST', 'cutover-raw-writer-operation', '2026-03-01T10:00:00.000Z', 'pending',
  'awaiting_dispatch', 'fixture-connector', true, true);"

# --------------------------------------------------------------------------- the old role stays out
echo "==> verifying the pre-cutover role is excluded by the database, not by convention"
OLD_ROLE_LOGIN="$(docker exec -i "$CONTAINER" psql -U "$OLD_WRITER_ROLE" -d "$DB_NAME" -c 'select 1' 2>&1 || true)"
echo "$OLD_ROLE_LOGIN" | grep -qi 'is not permitted to log in' \
  || fail "prior-role" "the pre-cutover role still logs in: $(echo "$OLD_ROLE_LOGIN" | head -1)"
ok "the pre-cutover role cannot log in"

OLD_ROLE_WRITE="$(docker exec -i "$CONTAINER" psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" -c "
SET ROLE $OLD_WRITER_ROLE;
INSERT INTO \"CaseMessage\" (\"messageId\", \"companyId\", \"caseId\", \"direction\", \"channel\", \"address\",
  \"contentKind\", \"text\", \"createdAt\")
VALUES ('11111111-1111-4111-8111-0000000001f1', '$COMPANY_A', '$CASE_WEB_OK', 'inbound', 'web_chat',
  'web-chat:session-a', 'text', 'revoked writer message', '2026-03-01T00:00:00.000Z');" 2>&1 || true)"
echo "$OLD_ROLE_WRITE" | grep -qi 'permission denied' \
  || fail "prior-role" "the pre-cutover role still writes the case tables: $(echo "$OLD_ROLE_WRITE" | head -1)"
ok "even if it could acquire a session, the pre-cutover role holds no write privilege"

EXCLUDED_AFTER="$(role_exclusion_state)"
[ "$EXCLUDED_AFTER" = "false,0,0,0,false,false" ] \
  || fail "prior-role" "the role regained access after the candidate: $EXCLUDED_AFTER"
ok "the candidate gave the role no access back"

# --------------------------------------------------------------------------- rollback
echo "==> rehearsing rollback with the application removed"
ROLLBACK_STATE="$(scalar -c "
SELECT (SELECT count(*) FROM \"CaseOriginRecord\")
    || ',' || (SELECT count(*) FROM \"CaseOriginQuarantine\")
    || ',' || (SELECT \"minimumWriterGeneration\" FROM \"CaseOriginPolicy\" WHERE \"policyId\" = 'case_origin')
    || ',' || (SELECT count(*) FROM \"CaseOriginRecord\" WHERE \"classification\" = 'ambiguous')
    || ',' || (SELECT count(*) FROM \"CaseOriginRecord\"
               WHERE \"classification\" = 'proven' AND \"capability\" = 'legacy_booking');")"
[ "$ROLLBACK_STATE" = "14,9,2,6,3" ] || fail "rollback" "the fence did not survive: $ROLLBACK_STATE"
ok "after rollback the origins, refusals and cutover generation are in place (14 origins, 9 refusals, generation 2, 6 ambiguous, 3 booking)"

expect_refusal "a rolled-back writer still cannot create a case" 'durable origin' "
BEGIN;
INSERT INTO \"ServiceCase\" (\"caseId\", \"companyId\", \"workflow\", \"requestSummary\", \"primaryChannel\",
  \"verificationId\", \"verificationStatus\", \"verificationExpiresAt\", \"lastStepId\", \"lastStep\",
  \"lastStepRecordedAt\", \"createdAt\", \"updatedAt\")
VALUES ('$CASE_ROLLED_BACK', '$COMPANY_A', 'update_booking', 'rolled back case', 'web_chat',
  '11111111-1111-4111-8111-000000000950', 'pending', '2026-03-01T00:00:00.000Z', 'request_opened',
  'request_opened', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z');
COMMIT;"

BOOKING_CAPABILITY="$(scalar -c "SELECT count(*) FROM \"CaseOriginRecord\"
  WHERE \"classification\" = 'proven' AND \"capability\" = 'legacy_booking'
    AND \"companyId\" = '$COMPANY_A';")"
[ "$BOOKING_CAPABILITY" = "2" ] \
  || fail "rollback" "the proven legacy booking capabilities did not survive: $BOOKING_CAPABILITY"
ok "exactly the two proven tenant-A histories keep a booking capability after rollback"

# Independently of what this rehearsal asserted before the rollback, the role and its grants must
# still be gone.
ROLLBACK_EXCLUDED="$(role_exclusion_state)"
[ "$ROLLBACK_EXCLUDED" = "false,0,0,0,false,false" ] \
  || fail "rollback" "the pre-cutover role is not excluded after rollback: $ROLLBACK_EXCLUDED"
ok "after rollback the pre-cutover role is still NOLOGIN, holds no grant of its own and has no session"

ROLLBACK_LOGIN="$(docker exec -i "$CONTAINER" psql -U "$OLD_WRITER_ROLE" -d "$DB_NAME" -c 'select 1' 2>&1 || true)"
echo "$ROLLBACK_LOGIN" | grep -qi 'is not permitted to log in' \
  || fail "rollback" "the pre-cutover role logged in after rollback: $(echo "$ROLLBACK_LOGIN" | head -1)"
ok "after rollback the pre-cutover role still cannot log in"

echo "==> cutover rehearsal passed"
echo "note: connector retirement and process rollback remain Phase 1C/4 work; this rehearsal covers the SQL half only"
