-- prepared-recovery-app.sql — the scoped application tuple of one finished prepared-recovery run.
--
--   psql "$APP_DSN" -X -q -A -t -v ON_ERROR_STOP=1 -f .github/ci/prepared-recovery-app.sql
--
-- Read-only: every statement of this session runs as a read-only transaction, so a mistake here
-- cannot write, lock a row for update or leave anything behind. The scope is the ordinary company
-- fixture the prepared-recovery driver uses and nothing wider, so a second tenant in the same
-- database is neither counted nor needed.
--
-- What one passing line means, for that one company:
--   * one case, one conversation, one accepted receipt and one prepared intention, joined as one
--     bound tuple: the conversation's own case, the receipt's own client message, and an intention
--     that names that same conversation, message and case;
--   * the original admission is intact — its committed admission ordinal and admission counter are
--     both 1, it is still `accepted`, not disposed, and it still holds its keyed witness, its replay
--     deadline and its sanitized checkpoint, which is present in `GuardInboxCheckpoint`;
--   * the intention was never claimed forward: generation 0, terminal `expired` at or after its own
--     immutable deadline, with no contacting, activation or prompt instant;
--   * exactly one `verification_withheld` audit on that case, carrying the closed one-key `expired`
--     detail, and exactly two `challenge_expired` intake blocks on it — the two refused fresh sends,
--     which are also the whole set of intake blocks this tenant recorded;
--   * no turn, no provider handle, no proof scope, verdict or completion, no continuation, no
--     verification record, no attempt reservation and no operation was written.
--
-- A mismatch raises `prepared-app: <token>` and prints no identifier; the one successful row is a
-- fixed summary of counts.
SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;
SET client_min_messages = warning;

DO $check$
DECLARE
  company    uuid := '4f3d2c1b-0a99-4b88-8776-655443322110';
  case_id    uuid;
  conv_id    uuid;
  msg_id     uuid;
  intent_id  uuid;
  n          bigint;
BEGIN
  -- ---- one row of each, and one application admission.
  SELECT count(*) INTO n FROM "ServiceCase" WHERE "companyId" = company;
  IF n <> 1 THEN RAISE EXCEPTION 'prepared-app: %', 'case-count'; END IF;
  SELECT count(*) INTO n FROM "Conversation" WHERE "companyId" = company;
  IF n <> 1 THEN RAISE EXCEPTION 'prepared-app: %', 'conversation-count'; END IF;
  SELECT count(*) INTO n FROM "ConversationReceipt" WHERE "companyId" = company;
  IF n <> 1 THEN RAISE EXCEPTION 'prepared-app: %', 'receipt-count'; END IF;
  SELECT count(*) INTO n FROM "ConversationIssuanceIntent" WHERE "companyId" = company;
  IF n <> 1 THEN RAISE EXCEPTION 'prepared-app: %', 'intent-count'; END IF;

  -- ---- the four rows are one tuple bound by company, conversation and client message.
  SELECT sc."caseId", cv."conversationId", r."clientMessageId", ci."intentId"
    INTO case_id, conv_id, msg_id, intent_id
    FROM "ServiceCase" sc
    JOIN "Conversation" cv
      ON cv."companyId" = sc."companyId" AND cv."caseId" = sc."caseId"
    JOIN "ConversationReceipt" r
      ON r."companyId" = cv."companyId" AND r."conversationId" = cv."conversationId"
    JOIN "ConversationIssuanceIntent" ci
      ON ci."companyId" = r."companyId" AND ci."conversationId" = r."conversationId"
     AND ci."clientMessageId" = r."clientMessageId" AND ci."caseId" = sc."caseId"
   WHERE sc."companyId" = company;
  IF case_id IS NULL OR conv_id IS NULL OR msg_id IS NULL OR intent_id IS NULL THEN
    RAISE EXCEPTION 'prepared-app: %', 'binding';
  END IF;

  -- ---- the original admission, its witness and its checkpoint are all still there.
  SELECT count(*) INTO n
    FROM "ConversationReceipt" r
    JOIN "GuardInboxCheckpoint" c
      ON c."companyId" = r."companyId" AND c."checkpointId" = r."checkpointId"
   WHERE r."companyId" = company
     AND r."state"::text = 'accepted'
     AND r."admissionOrdinal" = 1
     AND r."messageId" IS NOT NULL
     AND r."inboundRef" IS NOT NULL
     AND r."acceptedAt" IS NOT NULL
     AND r."disposedAt" IS NULL
     AND r."witnessDigest" IS NOT NULL
     AND r."witnessKeyVersion" IS NOT NULL
     AND r."witnessExpiresAt" IS NOT NULL
     AND r."replayExpiresAt" IS NOT NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'prepared-app: %', 'receipt-binding'; END IF;

  SELECT count(*) INTO n
    FROM "Conversation" cv
   WHERE cv."companyId" = company AND cv."conversationId" = conv_id
     AND cv."caseId" = case_id AND cv."admissionCounter" = 1 AND cv."retiredAt" IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'prepared-app: %', 'admission'; END IF;

  -- ---- the intention ended where it was prepared, at generation 0, never claimed forward.
  SELECT count(*) INTO n
    FROM "ConversationIssuanceIntent" ci
   WHERE ci."companyId" = company AND ci."intentId" = intent_id
     AND ci."state"::text = 'expired' AND ci."generation" = 0
     AND ci."contactingAt" IS NULL AND ci."activatedAt" IS NULL AND ci."promptedAt" IS NULL
     AND ci."terminalAt" IS NOT NULL AND ci."terminalAt" >= ci."expiresAt"
     AND ci."preparedAt" <= ci."expiresAt"
     AND ci."conversationId" = conv_id AND ci."clientMessageId" = msg_id AND ci."caseId" = case_id;
  IF n <> 1 THEN RAISE EXCEPTION 'prepared-app: %', 'intent-lifecycle'; END IF;

  -- ---- one expired withdrawal for this case, and the two refusals that followed the deadline.
  SELECT count(*) INTO n
    FROM "AuditEventRecord" a
   WHERE a."companyId" = company AND a."caseId" = case_id
     AND a."kind"::text = 'verification_withheld'
     AND a."details"->>'terminal' = 'expired';
  IF n <> 1 THEN RAISE EXCEPTION 'prepared-app: %', 'withdrawal'; END IF;

  SELECT count(*) INTO n
    FROM "GuardDecisionRecord" d
   WHERE d."companyId" = company AND d."caseId" = case_id
     AND d."stage"::text = 'intake' AND d."outcome"::text = 'block'
     AND d."winningRule"::text = 'challenge_expired';
  IF n <> 2 THEN RAISE EXCEPTION 'prepared-app: %', 'refusals'; END IF;

  -- ---- and those two are every block this tenant's intake recorded, not just two of more.
  SELECT count(*) INTO n
    FROM "GuardDecisionRecord" d
   WHERE d."companyId" = company
     AND d."stage"::text = 'intake' AND d."outcome"::text = 'block';
  IF n <> 2 THEN RAISE EXCEPTION 'prepared-app: %', 'blocks'; END IF;

  -- ---- and nothing was issued, held, reserved, spent or dispatched for the refusals.
  SELECT (SELECT count(*) FROM "ConversationTurn" x WHERE x."companyId" = company)
       + (SELECT count(*) FROM "ConversationIssuanceHandle" h
            JOIN "ConversationIssuanceIntent" i ON i."intentId" = h."intentId"
           WHERE i."companyId" = company)
       + (SELECT count(*) FROM "ConversationProofScope" x WHERE x."companyId" = company)
       + (SELECT count(*) FROM "ConversationProofVerdict" x WHERE x."companyId" = company)
       + (SELECT count(*) FROM "ConversationProofCompletion" x WHERE x."companyId" = company)
       + (SELECT count(*) FROM "ConversationContinuation" x WHERE x."companyId" = company)
       + (SELECT count(*) FROM "VerificationRecord" x WHERE x."companyId" = company)
       + (SELECT count(*) FROM "VerificationAttemptReservation" x WHERE x."companyId" = company)
       + (SELECT count(*) FROM "Operation" x WHERE x."companyId" = company)
    INTO n;
  IF n <> 0 THEN RAISE EXCEPTION 'prepared-app: %', 'writes'; END IF;
END
$check$;

SELECT format(
  'PREPARED_APP ok conversations=%s cases=%s receipts=%s intents=%s admissions=%s withdrawals=%s refusals=%s turns=%s handles=%s proofs=%s',
  (SELECT count(*) FROM "Conversation" WHERE "companyId" = '4f3d2c1b-0a99-4b88-8776-655443322110'),
  (SELECT count(*) FROM "ServiceCase" WHERE "companyId" = '4f3d2c1b-0a99-4b88-8776-655443322110'),
  (SELECT count(*) FROM "ConversationReceipt" WHERE "companyId" = '4f3d2c1b-0a99-4b88-8776-655443322110'),
  (SELECT count(*) FROM "ConversationIssuanceIntent" WHERE "companyId" = '4f3d2c1b-0a99-4b88-8776-655443322110'),
  (SELECT "admissionCounter" FROM "Conversation" WHERE "companyId" = '4f3d2c1b-0a99-4b88-8776-655443322110'),
  (SELECT count(*) FROM "AuditEventRecord" WHERE "companyId" = '4f3d2c1b-0a99-4b88-8776-655443322110'
     AND "kind"::text = 'verification_withheld'),
  (SELECT count(*) FROM "GuardDecisionRecord" WHERE "companyId" = '4f3d2c1b-0a99-4b88-8776-655443322110'
     AND "stage"::text = 'intake' AND "outcome"::text = 'block'
     AND "winningRule"::text = 'challenge_expired'),
  (SELECT count(*) FROM "ConversationTurn" WHERE "companyId" = '4f3d2c1b-0a99-4b88-8776-655443322110'),
  (SELECT count(*) FROM "ConversationIssuanceHandle" h
     JOIN "ConversationIssuanceIntent" i ON i."intentId" = h."intentId"
    WHERE i."companyId" = '4f3d2c1b-0a99-4b88-8776-655443322110'),
  (SELECT count(*) FROM "ConversationProofScope" WHERE "companyId" = '4f3d2c1b-0a99-4b88-8776-655443322110')
);
