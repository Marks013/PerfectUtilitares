BEGIN;

SET LOCAL lock_timeout = '5s';

-- The revision list and other history lookups filter AuditLog by (entity, entityId). Only an index
-- is added: the previous app version keeps working, and writes wait only while it is built.
CREATE INDEX "AuditLog_entity_entityId_idx" ON "AuditLog"("entity", "entityId");

COMMIT;
