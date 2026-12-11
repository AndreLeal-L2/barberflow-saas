#!/usr/bin/env bash
set -euo pipefail
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
image="${COMPASSO_BENCHMARK_IMAGE:-compasso-startup-test}"
container="compasso-runtime-schema-$$"
database_started=0
test_pid=""
docker image inspect "$image" >/dev/null
test -s backend/target/backend-0.0.1-SNAPSHOT.jar
if [[ -n "$(docker compose -f docker-compose.e2e.yml ps -aq database)" ]]; then
  echo 'Finish the existing E2E run before testing the restricted runtime.' >&2
  exit 1
fi
cleanup() {
  if [[ -n "$test_pid" ]] && kill -0 "$test_pid" 2>/dev/null; then
    kill -INT "$test_pid" 2>/dev/null || true
    wait "$test_pid" 2>/dev/null || true
  fi
  docker rm -f "$container" >/dev/null 2>&1 || true
  if [[ "$database_started" == 1 ]]; then
    docker compose -f docker-compose.e2e.yml down >&2
  fi
}
trap cleanup EXIT
database_started=1
docker compose -f docker-compose.e2e.yml up -d --wait >&2
docker run -d --name "$container" --cpus=1 --memory=2g \
  --network barberflow-e2e_default -p 127.0.0.1:18080:8080 \
  -e SPRING_PROFILES_ACTIVE=prod,vercel \
  -e BARBERFLOW_DATABASE_URL=jdbc:postgresql://database:5432/barberflow_e2e \
  -e BARBERFLOW_DATABASE_USERNAME=barberflow_e2e \
  -e BARBERFLOW_DATABASE_PASSWORD=barberflow_e2e \
  -e BARBERFLOW_PUBLIC_BASE_URL=http://127.0.0.1:4200 \
  -e BARBERFLOW_ALLOWED_ORIGINS=http://127.0.0.1:4200 \
  -e BARBERFLOW_MAIL_DELIVERY=log -e BARBERFLOW_MAIL_POLL_DELAY=3600000 \
  -e BARBERFLOW_REQUIRE_EMAIL_VERIFICATION=false "$image" \
  --app.security.session-cookie-secure=false --app.security.csrf-cookie-secure=false >&2
wait_for_api() {
  python3 - <<'PY'
import json, time, urllib.request
deadline = time.monotonic() + 90
while time.monotonic() < deadline:
    try:
        with urllib.request.urlopen('http://127.0.0.1:18080/actuator/health', timeout=1) as response:
            if json.load(response)['status'] == 'UP':
                break
    except (OSError, ValueError):
        pass
    time.sleep(0.2)
else:
    raise SystemExit('Isolated API did not become ready')
PY
}
wait_for_api
docker rm -f "$container" >/dev/null
docker compose -f docker-compose.e2e.yml exec -T database \
  psql -X -v ON_ERROR_STOP=1 -U barberflow_e2e -d barberflow_e2e < scripts/setup-runtime-role.sql
docker compose -f docker-compose.e2e.yml exec -T database \
  psql -X -v ON_ERROR_STOP=1 -U barberflow_e2e -d barberflow_e2e <<'SQL'
CREATE ROLE compasso_runtime_test LOGIN PASSWORD 'barberflow_e2e'
  INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, compasso_runtime_test;
GRANT compasso_runtime TO compasso_runtime_test;
SQL
(
  cd frontend
  export SPRING_FLYWAY_ENABLED=false BARBERFLOW_E2E_API_PORT=18080
  exec pnpm exec playwright test --config playwright.restricted.config.ts
) &
test_pid=$!
wait_for_api
docker compose -f docker-compose.e2e.yml exec -T database \
  psql -X -v ON_ERROR_STOP=1 -U barberflow_e2e -d barberflow_e2e < scripts/assert-runtime-privileges.sql
wait "$test_pid"
test_pid=""
