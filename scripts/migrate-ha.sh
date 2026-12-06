#!/usr/bin/env bash
# Dari — One-shot Home Assistant migration script (zero hybrid, single brain)
# Usage:
#   ./scripts/migrate-ha.sh <ssh_host> <home_id> [ha_config_dir] [dari_url]
# Example (migrating teddy -> Hut on Dari, then disabling HA on teddy):
#   ./scripts/migrate-ha.sh teddy hut /opt/homeassistant http://127.0.0.1:8789

set -euo pipefail

SRC_HOST="${1:-}"
HOME_ID="${2:-}"
SRC_DIR="${3:-/opt/homeassistant}"
DARI_URL="${4:-http://127.0.0.1:8789}"

if [[ -z "$SRC_HOST" || -z "$HOME_ID" ]]; then
  echo "Usage: $0 <ssh_host> <home_id> [ha_config_dir=/opt/homeassistant] [dari_url=http://127.0.0.1:8789]" >&2
  exit 1
fi

TMP_FILE="$(mktemp /tmp/dari-ha-entries.XXXXXX.json)"
trap 'rm -f "$TMP_FILE"' EXIT

echo "1/4 · Récupération de ${SRC_DIR}/.storage/core.config_entries depuis ${SRC_HOST}..."
ssh -o ConnectTimeout=8 "$SRC_HOST" "cat '${SRC_DIR}/.storage/core.config_entries'" > "$TMP_FILE"

echo "2/4 · Analyse des intégrations via Dari (${DARI_URL}/api/homes/${HOME_ID}/ha/import/preview)..."
PREVIEW="$(curl -fsS -X POST "${DARI_URL}/api/homes/${HOME_ID}/ha/import/preview" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @"$TMP_FILE")"

IMPORT_ID="$(echo "$PREVIEW" | python3 -c 'import sys,json; d=json.load(sys.stdin); print(d["import_id"])')"
echo "$PREVIEW" | python3 -c '
import sys, json
d = json.load(sys.stdin)
print(f"    Trouvé {len(d[\"entries\"])} intégration(s) ({d[\"skipped_count\"]} composants système ignorés):")
for e in d["entries"]:
    flag = " (déjà présent)" if e["already_present"] else ""
    print(f"      - {e[\"title\"]} [{e[\"domain\"]}]{flag}")
'

echo "3/4 · Migration dans le moteur Home Assistant intégré de Dari (maison: ${HOME_ID})..."
RESULT="$(curl -fsS -X POST "${DARI_URL}/api/homes/${HOME_ID}/ha/import/apply" \
  -H "Content-Type: application/json" \
  -d "{\"import_id\":\"${IMPORT_ID}\"}")"
echo "    Résultat: $RESULT"

echo "4/4 · Désactivation de l'ancien conteneur Home Assistant sur ${SRC_HOST} (zéro hybride)..."
ssh "$SRC_HOST" '
  if docker ps -a --format "{{.Names}}" | grep -qx homeassistant; then
    docker stop homeassistant >/dev/null 2>&1 || true
    docker update --restart=no homeassistant >/dev/null 2>&1 || true
    echo "    Ancien conteneur homeassistant arrêté et désactivé au boot sur $(hostname)."
  else
    echo "    Aucun conteneur nommé homeassistant trouvé sur $(hostname)."
  fi
'

echo "Migration terminée ! Ouvrez Dari → ${HOME_ID} → #domotique."
