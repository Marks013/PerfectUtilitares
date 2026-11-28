import contextlib, json, os, re, secrets, subprocess, time

reference = "postgres:17.10@sha256:a426e44bac0b759c95894d68e1a0ac03ecc20b619f498a91aae373bf06d8508d"
candidate = "perfectutilitares-postgres:17.12-wolfi"
expected_image = os.environ.get("PERFECTUTILITARES_POSTGRES_IMAGE_ID", "")
if not re.fullmatch("sha256:[a-f0-9]{64}", expected_image):
    raise SystemExit("PERFECTUTILITARES_POSTGRES_IMAGE_ID is required")
nonce = secrets.token_hex(8)
network = "perfectutilitares-pg-compat-" + nonce
label = "com.perfectutilitares.pg-compat=" + nonce

def docker(*args, **options):
    return subprocess.run(["docker", *args], capture_output=True, check=True, **options).stdout

@contextlib.contextmanager
def cluster(name, image, admin, network):
    password = secrets.token_hex(32)
    env = dict(os.environ, POSTGRES_PASSWORD=password)
    cid = docker("run", "-d", "--name", name, "--label", label,
                 "--network", network, "--memory", "768m", "--cpus", "0.75",
                 "--tmpfs", "/var/lib/postgresql/data:rw,nosuid,size=512m",
                 "--env", "POSTGRES_PASSWORD", "--env", "POSTGRES_USER=" + admin,
                 "--env", "POSTGRES_INITDB_ARGS=--locale=en_US.utf8 --encoding=UTF8",
                 "--env", "POSTGRES_HOST_AUTH_METHOD=scram-sha-256", image, env=env).decode().strip()
    assert re.fullmatch("[a-f0-9]{64}", cid)
    try:
        if image == candidate:
            actual_container_image = docker("inspect", "--format", "{{.Image}}", cid).decode().strip()
            if actual_container_image != expected_image:
                raise RuntimeError("The restore test container is not running the approved image")
        for _ in range(70):
            result = subprocess.run(["docker", "exec", cid, "pg_isready", "-q", "-h", "127.0.0.1", "-U", admin, "-d", "postgres"], capture_output=True)
            if result.returncode == 0:
                break
            status = json.loads(docker("inspect", cid))[0]["State"]
            if not status["Running"]:
                raise RuntimeError("Cluster stopped during init: " + docker("logs", "--tail", "10", cid).decode(errors="replace")[-1600:])
            time.sleep(1)
        else:
            raise RuntimeError("Proof cluster did not accept connections")
        yield cid
    finally:
        docker("rm", "-f", cid)

def psql(cid, name, database, sql):
    return docker("exec", "-i", cid, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
                  "--username", name, "--dbname", database, input=sql.encode()).decode().strip()

fixture = r"""
CREATE DATABASE app_proof;
\connect app_proof
CREATE EXTENSION pg_trgm;
CREATE EXTENSION btree_gist;
CREATE SCHEMA pgboss;
CREATE TABLE public.crew (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL UNIQUE);
CREATE INDEX crew_name_search ON public.crew USING gin (name gin_trgm_ops);
CREATE TABLE pgboss.job (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text NOT NULL);
ALTER TABLE pgboss.job OWNER TO proof_runtime;
GRANT USAGE ON SCHEMA public, pgboss TO proof_runtime;
GRANT SELECT ON public.crew TO proof_runtime;
INSERT INTO public.crew(name) VALUES ('Álvaro'),('Alvaro'),('João'),('Maria'),('Érico'),('Celina'),('Åke'),('ação'),('Álvara'),('Älvåro');
INSERT INTO pgboss.job(label) VALUES ('synthetic');
"""
comparison = """
SELECT string_agg(extname || ':' || extversion, ',' ORDER BY extname) FROM pg_extension;
SELECT count(*) || ':' || md5(string_agg(name, ':' ORDER BY name, name COLLATE "C")) FROM public.crew;
SELECT count(*) FROM public.crew WHERE name % 'Alvaro';
SELECT has_table_privilege('proof_runtime', 'public.crew', 'SELECT')
   AND NOT has_table_privilege('proof_runtime', 'public.crew', 'DELETE')
   AND has_table_privilege('proof_runtime', 'pgboss.job', 'INSERT');
SELECT count(*) = 1 FROM pgboss.job;
SELECT count(*) = 0 FROM pg_index WHERE NOT indisvalid;
SELECT xmlparse(document '<test/>') IS NOT NULL;
"""
metadata = """SELECT current_setting('server_version_num'), datlocprovider, datcollate, datctype,
datcollversion, pg_database_collation_actual_version(oid)
FROM pg_database WHERE datname = current_database();"""

actual = docker("image", "inspect", "--format", "{{.Id}}", candidate).decode().strip()
if actual != expected_image:
    raise SystemExit("The local PostgreSQL tag does not match the approved image ID")
docker("network", "create", "--internal", "--label", label, network)
try:
    target_name = "pu-pg-target-" + nonce
    with cluster("pu-pg-source-"+nonce, reference, "proof_source_admin", network) as src, \
         cluster(target_name, candidate, "proof_target_admin", network) as dst:
        synthetic_password = secrets.token_hex(32)
        psql(src, "proof_source_admin", "postgres", "CREATE ROLE proof_runtime LOGIN PASSWORD '" + synthetic_password + "';\n" + fixture)
        globals_sql = docker("exec", src, "pg_dumpall", "--roles-only", "--username", "proof_source_admin")
        archive = docker("exec", src, "pg_dump", "--create", "--format=custom", "--username", "proof_source_admin", "app_proof")
        psql(dst, "proof_target_admin", "postgres", globals_sql.decode())
        docker("exec", "-i", dst, "pg_restore", "--create", "--exit-on-error", "--username", "proof_target_admin", "--dbname", "postgres", input=archive)
        before = psql(src, "proof_source_admin", "app_proof", comparison)
        after = psql(dst, "proof_target_admin", "app_proof", comparison)
        assert before == after
        assert psql(dst, "proof_target_admin", "app_proof", "SELECT datcollversion IS NOT DISTINCT FROM pg_database_collation_actual_version(oid) FROM pg_database WHERE datname=current_database()") == "t"
        env = dict(os.environ, PGPASSWORD=synthetic_password)
        out = docker("exec", "--env", "PGPASSWORD", src, "psql", "-h", target_name, "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "proof_runtime", "-d", "app_proof", "-c", "BEGIN; INSERT INTO pgboss.job(label) VALUES ('role-check'); SELECT count(*) FROM public.crew; ROLLBACK;", env=env)
        assert out.decode().strip() == "10"
        print("Source version and collation:", psql(src, "proof_source_admin", "app_proof", metadata))
        print("Target version and collation:", psql(dst, "proof_target_admin", "app_proof", metadata))
        print("Trigram, locale order, extensions, indexes and runtime role grants verified after logical restore")
finally:
    docker("network", "rm", network)
