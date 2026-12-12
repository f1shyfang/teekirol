-- The fixed-window request budget of one exact Conversations principal scope.
--
-- Additive and forward-only, after 20261217090000_add_reservation_api_submission_id. No existing
-- column, row, index or trigger is changed: one new enum type, one new relation, its index and its
-- foreign key. Nothing is backfilled, because a budget starts empty for every scope and a window that
-- never ran has consumed nothing.
--
-- What the database enforces here, so that no service can be written to skip it:
--   * a bucket belongs to a principal scope that exists: `(companyId, principalId, endpoint)` is a
--     foreign key into the principal's own unique tuple, so a counter can never be opened for a
--     company, a principal or an endpoint on its own, and it cannot outlive the scope it budgets;
--   * a bucket is one of the three supported groups and nothing else, because the group is an enum
--     type rather than free text: a new route cannot arrive with a group of its own;
--   * a subject bucket is a retained HMAC and nothing else: `subjectDigest` is either the empty
--     digest, which is the principal's own bucket, or exactly 64 lowercase hex characters, which is
--     the ring's SHA-256 HMAC spelling. A subject, a token or any request content in that column is
--     refused by the check, so nothing but a keyed digest can be stored there;
--   * a window is exactly one whole minute of the UTC epoch: an instant with any fractional second
--     left is refused, so every process that derives the window from its clock lands on the same row
--     and no window straddles a boundary. The comparison is stated in UTC, so it does not vary with
--     the session's TimeZone;
--   * a count is never negative.
--
-- The relation holds a count, a group, a window and the scope. It has no column for a subject, a
-- credential, a request id, a conversation, a request body or any decision taken from them.
--
-- The primary key is the bucket identity `(companyId, principalId, endpoint, group, subjectDigest,
-- windowStart)`, which is also what an increment conflicts on. The secondary index carries the same
-- prefix without the digest, which is the path that prunes windows older than the one retained for one
-- principal scope and group, so that delete never scans the tenant.

-- CreateEnum
CREATE TYPE "ConversationHttpBucketGroup" AS ENUM ('start', 'proof', 'general');

-- CreateTable
CREATE TABLE "ConversationHttpBudget" (
    "companyId" UUID NOT NULL,
    "principalId" UUID NOT NULL,
    "endpoint" VARCHAR(120) NOT NULL,
    "bucketGroup" "ConversationHttpBucketGroup" NOT NULL,
    -- The principal's own bucket is the empty digest; a subject bucket is one retained HMAC.
    "subjectDigest" VARCHAR(80) NOT NULL,
    -- The fixed 60-second window this count belongs to, aligned to the epoch minute.
    "windowStart" TIMESTAMPTZ(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConversationHttpBudget_key" PRIMARY KEY ("companyId", "principalId", "endpoint", "bucketGroup", "subjectDigest", "windowStart"),
    -- A bucket is either the principal's, or one retained lowercase hex SHA-256 HMAC of a subject.
    CONSTRAINT "ConversationHttpBudget_subject_digest" CHECK ("subjectDigest" = '' OR "subjectDigest" ~ '^[a-f0-9]{64}$'),
    -- The window is exactly one whole minute of the UTC epoch: no fractional second survives this
    -- check. The truncation is done in UTC and converted back, so the result does not depend on the
    -- session's TimeZone setting and two processes cannot agree on a different boundary.
    CONSTRAINT "ConversationHttpBudget_window_aligned" CHECK (
        "windowStart" = date_trunc('minute', "windowStart" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    ),
    -- Consumption only ever moves forward.
    CONSTRAINT "ConversationHttpBudget_count_nonnegative" CHECK ("count" >= 0)
);

-- CreateIndex
CREATE INDEX "ConversationHttpBudget_window_idx" ON "ConversationHttpBudget"("companyId", "principalId", "endpoint", "bucketGroup", "windowStart");

-- AddForeignKey
-- The bucket is opened for an existing principal scope only, and the scope cannot be retired out from
-- under its counters.
ALTER TABLE "ConversationHttpBudget" ADD CONSTRAINT "ConversationHttpBudget_principal_fkey" FOREIGN KEY ("companyId", "principalId", "endpoint") REFERENCES "ConversationPrincipal"("companyId", "principalId", "endpoint") ON DELETE RESTRICT ON UPDATE CASCADE;
