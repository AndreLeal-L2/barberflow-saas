#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 ]]; then
  echo 'Use: verify-backup-e2e.sh ENCRYPTED_ARCHIVE PRIVATE_KEY_FILE' >&2
  exit 2
fi
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
archive="$1"
key_file="$2"
image="${COMPASSO_BENCHMARK_IMAGE:-compasso-startup-test}"
container="compasso-backup-schema-$$"
database_started=0
test -s "$archive"
test -s "$key_file"
docker image inspect "$image" >/dev/null
if [[ -n "$(docker compose -f docker-compose.e2e.yml ps -aq database)" ]]; then
  echo 'Finish the existing E2E database test before this restore drill.' >&2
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
# Only an empty database is visible to this process. It is stopped before data restoration.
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
    raise SystemExit('Schema preparation did not complete; no backup data was restored')
PY
docker rm -f "$container" >/dev/null
node scripts/application-backup.cjs verify-e2e "$archive" "$key_file"
