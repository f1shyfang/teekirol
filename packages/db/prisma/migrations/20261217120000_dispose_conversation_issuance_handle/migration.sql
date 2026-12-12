-- The guarded disposal of one activated challenge's protected provider payload.
--
-- Additive and forward-only, after 20261217110000_schedule_conversation_continuation. No table, no
-- column, no row, no index and no trigger of an earlier release is removed or rewritten: one existing
-- trigger function body is replaced with a body that keeps every refusal it already made and adds one
-- narrowly guarded removal, and one insert guard is added beside the two triggers that already guard
-- the relation. Nothing is backfilled, so every stored handle reads exactly as it did.
--
-- What the relation keeps, unchanged:
--   * a handle is still written once. `protectedHandle`, `channel`, `connectorId`, `boundAt` and the
--     intent it belongs to never move: UPDATE is refused exactly as before, and so is a nonempty
--     TRUNCATE. The only emptiness allowance is still the one an ordinary disposable-database reset
--     needs, and it is still decided by reading the relation the statement actually truncates.
--   * the deferred `ConversationIssuanceIntent_active_needs_handle` constraint trigger is untouched,
--     so an `active` intent still cannot commit without the payload it was activated with.
--
-- What this adds:
--   * one guarded removal. A handle row may be deleted only when the exact facts retention decided on
--     are still the facts on disk, all read from the rows themselves rather than from a caller:
--       - its intent is terminally ended (`expired` or `unavailable`) and records `terminalAt`, so the
--         one read path to the payload (`state = 'active'`) can never reach it again;
--       - that intent was activated, so the row is an activated provider binding and not a payload
--         written for a challenge that never contacted the provider;
--       - the intent's persisted conversation is its own tenant tuple — this company, this principal,
--         this conversation — and its *current* attached case is the case the intent was prepared for,
--         so a payload whose conversation lost, replaced or never carried that case is not removed;
--       - that case still carries the proven `conversations_v1` origin with the `read_and_handoff`
--         capability, so only a case this product's own API binding proved can shed a payload here;
--       - the intent's own admission receipt is the original admitted row — message, acceptance
--         instant, admission order and decision all present — is `spent` and records `disposedAt`, so
--         the recovery window that justified keeping the payload has ended and its checkpoint, witness
--         and retry binding are already gone;
--       - `terminalAt <= disposedAt`: the challenge ended before the admission was spent, which is the
--         order both the retention disposal and the proof settlement write. A row that does not satisfy
--         it is not disposed of here at all;
--       - `disposedAt >= LEAST(receipt.replayExpiresAt, conversation.retireAt)`: the admission was
--         spent no earlier than the earlier of the two deadlines that close it. A spent receipt keeps
--         its original immutable `replayExpiresAt`, so the window it was admitted under is read from
--         the row rather than assumed from a clock, and a conversation retired inside that window
--         closes the admission at its own retirement. Both instants are durable facts, never guesses,
--         and no instant is replaced to satisfy the predicate;
--       - the challenge's proof work is settled: no counted `pending` slot the provider may still
--         answer, no `outstanding` completion the app still owes its own history, and no `queued`
--         continuation that has still to run or be retired. The first two are exactly the conditions
--         the application's own disposal defers to, and the existing proof repair, completion and
--         continuation passes keep owning them; the third is the held work of this exact
--         `(C, M, H)`, which the disposal retires before it spends. The slots and completions are read
--         by the challenge's own `(company, verification)` identity, which is exact — one verification
--         belongs to one intent — so the guard is never narrower than the rows it has to keep.
--     The occupied turn of the admission is not repeated here: the turn's own foreign key references
--     the receipt with its state, so a `spent` receipt cannot still have a holding turn — the two
--     cannot describe one admission at once, whatever binary wrote them.
--     The case binding itself is proven once, when a conversation binds its case
--     (`Conversation_require_api_case_origin`), and that row is immutable; the removal reads the same
--     facts again from its own rows so the boundary is proven where the payload goes, not only where
--     the conversation was bound.
--     Everything else — a live stage, a missing activation, an accepted receipt, a reversed
--     chronology, an unproven or replaced case, owed proof work — is refused with the same
--     `insufficient_privilege` / `restrict_violation` shape as before, so a generic `DELETE`, an
--     operator's `DELETE ... WHERE`, a cascading rewrite or a future service cannot remove a payload
--     nobody has qualified.
--
--     The application instant is deliberately not a trigger condition. The repository's own guarded
--     statement carries the instant it judged the row due at, and this function carries the durable
--     facts that make the removal safe whatever instant a writer claims. There is no relation-wide
--     grant change: this deployment runs a single owning application role, so the precise predicate
--     is the guard rather than a separate maintenance role.
--   * one insert guard, with the row lock that makes it hold under concurrency. A handle may be bound
--     only to a claimed challenge: the intent has to exist and to be `contacting` or `active`. A
--     `prepared` intent has contacted nothing, and a terminal one has already ended — so once this
--     migration's disposal has removed a payload, no later insert, retry, restart or replayed
--     activation can recreate it. The parent intent row is read *with a lock*, so an insert can never
--     decide on a stage a concurrent terminal transition is about to replace: the lock waits for that
--     writer to commit and the stage is then re-read as it stands, which is the one fresh read the
--     decision is made on. This is the same order every other writer of the relation takes — the
--     intent row first, the payload second — so the activation that writes the payload, the
--     termination that ends the challenge and this guard are serialized rather than racing. The
--     existing uniqueness of `intentId` and the intent lifecycle's one-way transitions already made a
--     second binding impossible; this makes the terminal re-creation impossible at the relation
--     itself.
--
-- Concurrency: the guarded delete takes the row it removes, and the facts it reads are the same rows
-- the disposal transaction already holds (its conversation, receipt and intent are locked by the
-- application before this statement runs, in the existing session lock and row lock order). The reads
-- are one snapshot inside that statement, so a row that moved underneath it refuses rather than
-- removing a payload on stale evidence.

-- ---------------------------------------------------------------------------
-- The one guarded removal, in the relation's existing write-once trigger.
--
-- The UPDATE refusal, the nonempty-TRUNCATE refusal and the emptiness read on the relation the
-- statement actually truncates are the ones this migration found; only the DELETE branch is new.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "ConversationIssuanceHandle_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  handle_rows_exist boolean;
  target_intent record;
  target_conversation record;
  target_receipt record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'an issuance handle is written once and never rewritten'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'TRUNCATE' THEN
    -- Emptiness of the relation this statement is actually truncating, quoted as written.
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I)', TG_TABLE_SCHEMA, TG_TABLE_NAME)
      INTO handle_rows_exist;
    IF NOT handle_rows_exist THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'an issuance handle is never removed by a nonempty truncate'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The exact intent this payload was bound to. The foreign key keeps it present, so a missing row is
  -- an integrity answer, not a removal anybody may take.
  SELECT i."state"::text AS "state", i."companyId", i."principalId", i."conversationId",
         i."clientMessageId", i."caseId", i."challengeAlias", i."verificationId",
         i."activatedAt", i."terminalAt"
    INTO target_intent
    FROM "ConversationIssuanceIntent" i
   WHERE i."intentId" = OLD."intentId";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'an issuance handle is removed only with the intent it was activated for'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF target_intent."state" NOT IN ('expired', 'unavailable')
     OR target_intent."terminalAt" IS NULL
     OR target_intent."activatedAt" IS NULL THEN
    RAISE EXCEPTION 'an issuance handle is removed only after its activated challenge ended terminally'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The conversation the intent is persisted against, read through the whole tenant tuple the intent
  -- carries, and only while its *current* attached case is the case that intent was prepared for. A
  -- conversation that dropped, replaced or never carried that case answers nothing here.
  SELECT c."caseId", c."retireAt"
    INTO target_conversation
    FROM "Conversation" c
   WHERE c."companyId" = target_intent."companyId"
     AND c."conversationId" = target_intent."conversationId"
     AND c."principalId" = target_intent."principalId"
     AND c."caseId" = target_intent."caseId";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'an issuance handle is removed only from the conversation and current case its intent names'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The case's proven origin and the capability it was proven with: the one binding this product's
  -- API flow writes, and the only kind of case whose challenge can hold a routing payload at all.
  IF NOT EXISTS (
    SELECT 1
    FROM "CaseOriginRecord" o
    WHERE o."companyId" = target_intent."companyId"
      AND o."caseId" = target_intent."caseId"
      AND o."origin" = 'conversations_v1'
      AND o."classification" = 'proven'
      AND o."capability" = 'read_and_handoff'
  ) THEN
    RAISE EXCEPTION 'an issuance handle is removed only from a proven conversations_v1 read-and-handoff case'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The intent's own admission: the exact `(C, M)` identity, the original admitted row — message,
  -- acceptance, admission order and decision — the `spent` disposition, and the immutable deadline the
  -- recovery window was admitted under. A tombstone, a receipt whose original admission is not there
  -- and a receipt that lost its deadline all answer nothing.
  SELECT r."state"::text AS "state", r."disposedAt", r."replayExpiresAt"
    INTO target_receipt
    FROM "ConversationReceipt" r
   WHERE r."companyId" = target_intent."companyId"
     AND r."principalId" = target_intent."principalId"
     AND r."conversationId" = target_intent."conversationId"
     AND r."clientMessageId" = target_intent."clientMessageId"
     AND r."messageId" IS NOT NULL
     AND r."acceptedAt" IS NOT NULL
     AND r."admissionOrdinal" IS NOT NULL
     AND r."decisionId" IS NOT NULL;

  IF NOT FOUND
     OR target_receipt."state" <> 'spent'
     OR target_receipt."disposedAt" IS NULL
     OR target_receipt."replayExpiresAt" IS NULL THEN
    RAISE EXCEPTION 'an issuance handle is removed only after its own original admission was spent'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The order the two writes put it in: the challenge ended first, and the admission was spent at or
  -- after the earlier of the deadline it was admitted under and the retirement deadline of the
  -- conversation it belongs to. Both instants are the rows' own; neither is a caller's clock, and
  -- neither is replaced to satisfy the comparison.
  IF target_intent."terminalAt" > target_receipt."disposedAt" THEN
    RAISE EXCEPTION 'an issuance handle is removed only from a challenge that ended before its admission was spent'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF target_receipt."disposedAt" < LEAST(target_receipt."replayExpiresAt", target_conversation."retireAt") THEN
    RAISE EXCEPTION 'an issuance handle is removed only once the earlier of its recovery and retirement deadlines has passed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The proof work of exactly this challenge, as the application's own disposal defers to it.
  IF EXISTS (
    SELECT 1
    FROM "VerificationAttemptReservation" v
    WHERE v."companyId" = target_intent."companyId"
      AND v."verificationId" = target_intent."verificationId"
      AND v."outcome" = 'pending'::"VerificationAttemptOutcome"
  ) THEN
    RAISE EXCEPTION 'an issuance handle is removed only once the counted slots of its challenge are settled'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "ConversationProofCompletion" c
    WHERE c."companyId" = target_intent."companyId"
      AND c."verificationId" = target_intent."verificationId"
      AND c."state" = 'outstanding'
  ) THEN
    RAISE EXCEPTION 'an issuance handle is removed only once the completions of its challenge are repaired'
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- The held work of this exact `(C, M, H)`: a queued continuation is work the app still owes, and the
  -- disposal retires it before it spends. A payload is never removed ahead of it.
  IF EXISTS (
    SELECT 1
    FROM "ConversationContinuation" n
    WHERE n."companyId" = target_intent."companyId"
      AND n."conversationId" = target_intent."conversationId"
      AND n."clientMessageId" = target_intent."clientMessageId"
      AND n."challengeAlias" = target_intent."challengeAlias"
      AND n."state" = 'queued'
  ) THEN
    RAISE EXCEPTION 'an issuance handle is removed only once the work queued under its challenge has run or been retired'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- A handle is bound only to a claimed challenge, and never to an ended one.
--
-- Activation writes the intent's acceptance and then this payload in the same commit, and the deferred
-- constraint above permits either order, so the stage checked here is the claimed stage the acceptance
-- was bound in: `contacting` or `active`. `prepared` has contacted nothing, and `expired` /
-- `unavailable` has already ended — a terminal intent therefore cannot be given a payload again, by
-- this release or by any later writer.
--
-- The stage is read with a row lock on the parent intent, so the answer is the stage as it stands after
-- any writer that already holds the row has committed, never a snapshot taken beside them. A concurrent
-- terminal transition therefore commits before this read, and the reintroduction it would have allowed
-- is refused instead. The lock is taken on the intent row this insert already depends on, in the order
-- every writer of the relation uses — intent first, payload second — so the activation, the termination
-- and this guard serialize on one row rather than on two.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "ConversationIssuanceHandle_guard_insert"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bound_stage text;
BEGIN
  SELECT i."state"::text INTO bound_stage
    FROM "ConversationIssuanceIntent" i
   WHERE i."intentId" = NEW."intentId"
     FOR SHARE;

  IF bound_stage IS NULL THEN
    RAISE EXCEPTION 'an issuance handle is bound only to an intent that exists'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF bound_stage NOT IN ('contacting', 'active') THEN
    RAISE EXCEPTION 'an issuance handle is bound only to a claimed challenge, never to a prepared or ended one'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "ConversationIssuanceHandle_guard_insert"
  BEFORE INSERT ON "ConversationIssuanceHandle"
  FOR EACH ROW EXECUTE FUNCTION "ConversationIssuanceHandle_guard_insert"();
