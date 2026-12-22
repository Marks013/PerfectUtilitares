BEGIN;

SET LOCAL lock_timeout = '5s';

-- An administrator may also delete an entry that nothing uses, even after the codes were sealed.
-- The application checks usage and states that intent for one transaction only.
CREATE OR REPLACE FUNCTION protect_system_shift_identity() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  seal TIMESTAMP(3);
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'The system shift catalog cannot be truncated.' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' AND current_setting('escalas.catalog_admin_edit', true) = 'on' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF current_setting('escalas.catalog_admin_edit', true) = 'on'
      AND (OLD."id", OLD."createdAt") IS NOT DISTINCT FROM (NEW."id", NEW."createdAt") THEN
      RETURN NEW;
    END IF;
    IF (OLD."id", OLD."firstIn", OLD."firstOut", OLD."secondIn", OLD."secondOut", OLD."createdAt")
      IS DISTINCT FROM
      (NEW."id", NEW."firstIn", NEW."firstOut", NEW."secondIn", NEW."secondOut", NEW."createdAt") THEN
      RAISE EXCEPTION 'System shift identities and clock marks cannot be changed.' USING ERRCODE = '55000';
    END IF;
    IF OLD."code" = NEW."code" THEN
      RETURN NEW;
    END IF;
  END IF;
  SELECT "sealedAt" INTO seal FROM "GlobalShiftCatalogSequence" WHERE "id" = 'global' FOR UPDATE;
  IF NOT FOUND OR seal IS NOT NULL THEN
    RAISE EXCEPTION 'System shift codes are sealed and permanent. Archive the entry instead.' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
