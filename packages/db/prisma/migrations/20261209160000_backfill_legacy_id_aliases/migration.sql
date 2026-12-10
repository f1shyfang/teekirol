-- One-time additive backfill of outward aliases for identifiers that were derived from content.
--
-- Before this release the web projection path derived a logical request id — and, through it, a
-- decision id — from the text it decided. Both identifier spaces are still stored, and both are
-- still what every internal association references, so the history is not rewritten. What a
-- reader is served from now on is an independently generated reference, inserted here once per
-- (company, kind, stored id).
--
-- Selection is by the ruleset release of the row, not by a clock: `guard.rules.1` is the release
-- the content-derived path wrote and no writer emits it any more, so this backfill covers every
-- affected row that exists at migration time exactly once, and a later run of the remediation
-- entry point cannot reach a row this build recorded. Migration-time dispositions about stored
-- content are excluded by actor kind: they are not projections, and their identifiers are
-- content-free already.
--
-- The stages covered are the two the prior web path recorded: a re-check of stored content
-- (`legacy_projection`) and the reply-field preparation check (`preparation`). `previousDecisionId`
-- chains and pagination cursors resolve through these rows because the stored identifier stays
-- the primary key of the mapping.

INSERT INTO "LegacyIdAlias" ("companyId", "kind", "storedId", "publicId", "mappingVersion", "createdAt")
SELECT
  "companyId",
  'decision',
  "decisionId",
  gen_random_uuid(),
  'alias.v1',
  CURRENT_TIMESTAMP
FROM "GuardDecisionRecord"
WHERE "rulesetRelease" = 'guard.rules.1'
  AND "stage" IN ('legacy_projection', 'preparation')
  AND "actorKind" <> 'system'
ON CONFLICT DO NOTHING;

INSERT INTO "LegacyIdAlias" ("companyId", "kind", "storedId", "publicId", "mappingVersion", "createdAt")
SELECT
  "companyId",
  'logical_request',
  "logicalRequestId",
  gen_random_uuid(),
  'alias.v1',
  CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT "companyId", "logicalRequestId"
  FROM "GuardDecisionRecord"
  WHERE "rulesetRelease" = 'guard.rules.1'
    AND "stage" IN ('legacy_projection', 'preparation')
    AND "actorKind" <> 'system'
) AS affected
ON CONFLICT DO NOTHING;
