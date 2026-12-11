#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
image="${COMPASSO_BENCHMARK_IMAGE:-compasso-startup-test}"
container="compasso-load-test-$$"
database_started=0

docker image inspect "$image" >/dev/null
if [[ -n "$(docker compose -f docker-compose.e2e.yml ps -aq database)" ]]; then
  echo 'An E2E database already exists. Finish its test run before this benchmark.' >&2
  exit 1
fi
cleanup() {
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
python3 - <<'PY'
import json, time, urllib.error, urllib.request
deadline = time.monotonic() + 30
while time.monotonic() < deadline:
    try:
        with urllib.request.urlopen('http://127.0.0.1:18080/actuator/health', timeout=1) as response:
            if json.load(response)['status'] == 'UP':
                break
    except (OSError, ValueError):
        pass
    time.sleep(0.2)
else:
    raise SystemExit('Isolated API did not become ready; benchmark was not run')
PY
node scripts/benchmark-e2e.cjs
