#!/usr/bin/env bash
#
# Builds, migrates, seeds and loads the full demo on a demo server.
# docs/DEPLOY_VPS.md §16. DEMO BRANCH ONLY — see DEMO_BRANCH.md.
#
#   deploy/demo-setup.sh                  load the demo; parts already there are skipped
#   deploy/demo-setup.sh --reset          wipe the database first, then load it fresh
#   deploy/demo-setup.sh --reset --yes    the same without the question (for a nightly cron)
#
# Run it from the repository on the server, with .env.production filled in as
# §6 describes. It never runs against a database that holds any workspace other
# than the demo one: dummy customers and a published demo password do not belong
# beside a real forwarder's records.

set -euo pipefail
cd "$(dirname "$0")/.."

RESET=false
ASSUME_YES=false
for arg in "$@"; do
  case "$arg" in
    --reset) RESET=true ;;
    --yes) ASSUME_YES=true ;;
    *) echo "Unknown option: $arg (use --reset and/or --yes)"; exit 2 ;;
  esac
done

if [ ! -f DEMO_BRANCH.md ]; then
  echo "This checkout is not the demo-data branch (there is no DEMO_BRANCH.md)."
  echo "Dummy data is only ever loaded from that branch. Nothing has been changed."
  exit 1
fi

ENV_FILE=.env.production
if [ ! -f "$ENV_FILE" ]; then
  echo "$ENV_FILE is missing — create it as docs/DEPLOY_VPS.md §6 describes."
  exit 1
fi
set -a
# shellcheck disable=SC1090
. "./$ENV_FILE"
set +a

: "${POSTGRES_USER:?POSTGRES_USER is not set in .env.production}"
: "${FF_APP_PASSWORD:?FF_APP_PASSWORD is not set in .env.production}"
: "${SEED_SUPERADMIN_PASSWORD:?Set SEED_SUPERADMIN_PASSWORD in .env.production — the demo superadmin signs in with it}"

SLUG="${DEMO_TENANT_SLUG:-demo}"
NAME="${DEMO_TENANT_NAME:-Demo Freight Ltd}"
DB="${POSTGRES_DB:-ff_erp}"
if [ -n "${DEMO_URL:-}" ]; then
  URL="$DEMO_URL"
elif [ -n "${DEFAULT_TENANT_SLUG:-}" ]; then
  URL="https://${APP_DOMAIN}"
else
  URL="https://${SLUG}.${APP_DOMAIN}"
fi
URL="${URL%/}"

COMPOSE="docker compose -f docker-compose.prod.yml --env-file $ENV_FILE"

sql() {
  # $1 database, $2 statement. Tuples only, unaligned: the bare value.
  $COMPOSE exec -T postgres psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1" -tAc "$2"
}

say() {
  echo
  echo "==> $*"
}

say "Demo workspace \"$SLUG\" at $URL"

say "Building the images (10–30 minutes the first time)"
$COMPOSE build
$COMPOSE build tools

say "Starting the database"
$COMPOSE up -d --wait postgres

# The tenant table does not exist on a brand-new database; that counts as none.
others="$(sql "$DB" "SELECT count(*) FROM tenant WHERE slug <> '$SLUG'" 2>/dev/null || echo 0)"
if [ "${others:-0}" != "0" ]; then
  echo
  echo "This database holds $others workspace(s) other than \"$SLUG\"."
  echo "That is a real server, not a demo one. Dummy data is not loaded here, and nothing has been changed."
  exit 1
fi

if $RESET; then
  if ! $ASSUME_YES; then
    echo
    echo "--reset deletes EVERYTHING in database \"$DB\" on this server and loads the demo again."
    read -r -p "Type the workspace slug ($SLUG) to go on: " answer
    if [ "$answer" != "$SLUG" ]; then
      echo "Nothing has been changed."
      exit 1
    fi
  fi
  say "Wiping database $DB"
  $COMPOSE stop api web caddy >/dev/null 2>&1 || true
  sql postgres "DROP DATABASE IF EXISTS \"$DB\" WITH (FORCE)"
  sql postgres "CREATE DATABASE \"$DB\" OWNER \"$POSTGRES_USER\""
fi

say "Migrations"
$COMPOSE run --rm tools pnpm db:deploy

say "Giving ff_app its password"
sql "$DB" "ALTER ROLE ff_app LOGIN PASSWORD '$FF_APP_PASSWORD'" >/dev/null

say "Permissions, lookups and the \"$SLUG\" workspace"
$COMPOSE run --rm \
  -e SEED_DEV_TENANT=true \
  -e SEED_TENANT_SLUG="$SLUG" \
  -e SEED_TENANT_NAME="$NAME" \
  -e SEED_SUPERADMIN_PASSWORD="$SEED_SUPERADMIN_PASSWORD" \
  tools pnpm db:seed

say "Demo data, part 1 — masters, sales, outbound sea bookings"
loaded="$(sql "$DB" "SELECT count(*) FROM shipment s JOIN tenant t ON t.id = s.tenant_id WHERE t.slug = '$SLUG' AND s.code LIKE 'DEMO-%'")"
if [ "$loaded" = "0" ]; then
  $COMPOSE run --rm -e DEMO_TENANT_SLUG="$SLUG" tools pnpm db:demo
else
  echo "already loaded — skipped (deploy/demo-setup.sh --reset starts again from nothing)"
fi

say "Demo data, part 2 — inbound and air bookings, agent inquiries"
$COMPOSE run --rm -e DEMO_TENANT_SLUG="$SLUG" tools pnpm db:demo:more

say "Starting the app"
$COMPOSE up -d

echo "Waiting for $URL/api/health (Caddy may still be fetching the certificate)…"
for _ in $(seq 1 60); do
  if curl -fsS "$URL/api/health" >/dev/null 2>&1; then break; fi
  sleep 5
done
if ! curl -fsS "$URL/api/health" >/dev/null 2>&1; then
  echo "$URL/api/health does not answer. Check DNS and '$COMPOSE logs caddy', then run this again —"
  echo "everything up to here is kept."
  exit 1
fi

API_ENV=(-e API_URL="$URL" -e TENANT_SLUG="$SLUG" -e DEMO_USER=superadmin -e DEMO_PASSWORD="$SEED_SUPERADMIN_PASSWORD")

say "Demo data, part 3 — load plans, advises, BL drafts (through the API)"
$COMPOSE run --rm "${API_ENV[@]}" tools node scripts/demo-documentation.mjs

say "Demo data, part 4 — every other screen (through the API)"
$COMPOSE run --rm "${API_ENV[@]}" tools node scripts/demo-full.mjs

echo
echo "The demo is ready at $URL/login"
echo "  superadmin            / the SEED_SUPERADMIN_PASSWORD in .env.production"
echo "  demo-nasir, demo-rakib, demo-mahbub, demo-sharmin, demo-ayesha, demo-agent"
echo "                        / ChangeMe!2026"
echo "  demo-portal-customer  / PortalTest!2026"
