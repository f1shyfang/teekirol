-- Bind the stable delivery facts to the intake checkpoint, and scope a delivery to the endpoint
-- that issued it.
--
-- Two identities of one delivery disagreed. The guard's intake scope is
-- (company, channel, endpoint, provider event), while the delivery ledger deduplicated on
-- (company, channel, sender address, provider delivery id) — no endpoint, so the same provider
-- id from the same sender to two registered numbers of one company collided into one row and
-- the second delivery was answered as a duplicate of the first. A provider id is only unique
-- inside the endpoint that issued it, so the endpoint belongs in the delivery identity.
--
-- `GuardInboxCheckpoint.deliveryFacts` is the restricted record of *which* delivery an admission
-- was taken for: the trusted sender, the declared route and attachments, the asserted consent and
-- the references the callback carried. It is deliberately not `fields`: that document is the
-- customer's payload, and routing material is never put into a customer field to reuse its
-- storage. The column holds no body, subject, proof, secret or receipt instant, and it is not
-- read by the decision, audit, operator or model paths.
--
-- Both changes are forward-only and additive in the sense that matters for a rollback: no row is
-- rewritten, no earlier migration is edited, and a delivery recorded before this migration keeps
-- its row with the empty endpoint scope — which is exactly the "recorded before the endpoint was
-- part of the identity" state the repository recognises rather than guessing at.

-- ------------------------------------------------------------------ checkpoint metadata

ALTER TABLE "GuardInboxCheckpoint" ADD COLUMN "deliveryFacts" JSONB;

-- A nullable object of bounded size: the shape itself is validated by the application against
-- `guardInboundDeliveryFactsSchema`, and this constraint keeps a writer that bypasses the
-- repository from storing a scalar, an array or an unbounded document in a restricted column.
--
-- The envelope is sized from the validated facts rather than guessed at. The largest document the
-- contract accepts is a 320-character sender, four 320-character route entries, eight 64-character
-- content types, a consent record of a status, a UUID and a timestamp, and ten 385-character
-- Message-IDs: 6,035 characters of value in total, and therefore at most 12,070 bytes when every
-- one of them needs JSON escaping. With the member names and jsonb's own per-value overhead that
-- stays under 13 KB, so 16,384 is a bound a permitted delivery can never breach — the alternative,
-- which the first draft of this migration had, was a constraint failure an operator would see as
-- an unexplained retry on a delivery the tenant had every right to send. The column is still far
-- below a document column: nothing content-bearing is ever written here.
ALTER TABLE "GuardInboxCheckpoint"
  ADD CONSTRAINT "GuardInboxCheckpoint_delivery_facts_object"
  CHECK (
    "deliveryFacts" IS NULL
    OR (
      jsonb_typeof("deliveryFacts") = 'object'
      AND pg_column_size("deliveryFacts") <= 16384
    )
  );

-- ------------------------------------------------------------------ delivery identity

ALTER TABLE "InboundDelivery" ADD COLUMN "endpointRef" VARCHAR(200) NOT NULL DEFAULT '';

-- The old key is replaced rather than kept beside the new one: keeping it would still collapse
-- two endpoints' deliveries of the same provider id into one row, which is the defect.
ALTER TABLE "InboundDelivery" DROP CONSTRAINT "InboundDelivery_pkey";
ALTER TABLE "InboundDelivery"
  ADD CONSTRAINT "InboundDelivery_pkey"
  PRIMARY KEY ("companyId", "channel", "endpointRef", "address", "deliveryId");

-- The scoped lookup a repository makes when it has to recognise a row recorded before the
-- endpoint was part of the identity. It is an index, not a uniqueness rule.
CREATE INDEX "InboundDelivery_legacy_scope_idx"
  ON "InboundDelivery" ("companyId", "channel", "address", "deliveryId");
