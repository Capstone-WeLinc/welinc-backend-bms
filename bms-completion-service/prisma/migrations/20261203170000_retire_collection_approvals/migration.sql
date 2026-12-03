-- Spec bms/0049: the CS collection submission and Admin verification workflow is retired.
-- Keep the collection records for audit, but ensure they can no longer be mistaken for
-- verified payments or remain actionable after the old approval endpoints are removed.
WITH withdrawn AS (
  UPDATE "collections"
  SET "status" = 'WITHDRAWN',
      "decision_reason" = COALESCE("decision_reason", 'Collection approval workflow retired (spec bms/0049)'),
      "changed_at" = CURRENT_TIMESTAMP
  WHERE "status" IN ('PENDING', 'VERIFYING')
  RETURNING "id"
)
INSERT INTO "approval_audit_events" (
  "id", "item_type", "item_id", "actor_id", "action", "reason", "created_at"
)
SELECT
  gen_random_uuid(),
  'collection',
  "id",
  '00000000-0000-0000-0000-000000000049'::uuid,
  'withdrawn',
  'Collection approval workflow retired (spec bms/0049)',
  CURRENT_TIMESTAMP
FROM withdrawn;
