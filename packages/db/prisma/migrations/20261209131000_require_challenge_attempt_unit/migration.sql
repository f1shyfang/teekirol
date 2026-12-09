-- Require the bounded attempt unit for a challenge decision.
--
-- Additive only, and a separate migration from the enum values it names: the values are
-- appended first so an existing row keeps its meaning.
--
-- The comparison is deliberately made on `stage::text`, not on the enum literal. PostgreSQL
-- refuses to *use* an enum value in the transaction that added it ("unsafe use of new value of
-- enum type", SQLSTATE 55P04), and a CHECK that names a literal casts it to the enum, so a
-- migration runner that applies the value list and this constraint together fails with P3018.
-- Comparing the text form keeps the constraint installable in either order while enforcing
-- exactly the same three stages: the literals below are plain `text` and never touch the enum.
--
-- A challenge decision is bounded by its attempt number against the limit in force, which is
-- what `ruleUnit` expresses. Requiring that unit for exactly these three stages makes the
-- repository projection and the stored row agree: a writer cannot append a challenge decision
-- whose bounded unit is a byte count, a segment count or absent.

ALTER TABLE "GuardDecisionRecord"
  ADD CONSTRAINT "GuardDecision_challenge_attempt_unit"
  CHECK (
    "stage"::text NOT IN ('verification_reserve', 'verification_settle', 'verification_refuse')
    OR ("ruleUnit" IS NOT NULL AND "ruleUnit"->>'unit' = 'attempts')
  );
