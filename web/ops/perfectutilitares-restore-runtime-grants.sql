-- Legacy snapshots omitted ACLs. Restore the documented runtime split in the
-- disposable candidate database, using the existing role and password.
DO $$
DECLARE
  item record;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'perfect_runtime') THEN
    RETURN;
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO perfect_runtime', current_database());
  GRANT USAGE ON SCHEMA public TO perfect_runtime;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO perfect_runtime;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO perfect_runtime;
  IF to_regclass('public."_prisma_migrations"') IS NOT NULL THEN
    REVOKE ALL ON TABLE public."_prisma_migrations" FROM perfect_runtime;
  END IF;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO perfect_runtime;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO perfect_runtime;

  IF to_regnamespace('pgboss') IS NULL THEN
    CREATE SCHEMA pgboss AUTHORIZATION perfect_runtime;
    RETURN;
  END IF;
  ALTER SCHEMA pgboss OWNER TO perfect_runtime;
  FOR item IN
    SELECT c.relname, c.relkind
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'pgboss' AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
    ORDER BY c.relkind = 'S'
  LOOP
    EXECUTE format('ALTER %s pgboss.%I OWNER TO perfect_runtime',
      CASE item.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END, item.relname);
  END LOOP;
  FOR item IN
    SELECT p.oid::regprocedure AS signature, p.prokind
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'pgboss'
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO perfect_runtime',
      CASE item.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END, item.signature);
  END LOOP;
END
$$;
