#!/bin/bash
# Gate 4 receipt: three-table tombstones via scoped delete_for_key(hits) List form.
set -euo pipefail
RIG=/tmp/opencode/r1314/tombstone-rig
rm -rf "$RIG"
cp -a /tmp/opencode/r1314/rig "$RIG"
cd "$RIG"
B=/tmp/opencode/r1314/belay
DB=/tmp/opencode/r1314/belay-db
GJ=<home>/Projects/Personal/belay-indexer/data/bin/gojson
COMMON=(--world demo --db-path "$RIG/data/index.db" --foreign "go.sqlite=$DB" --secrets-key-file "$RIG/secrets.key")
PROG=backend/records.belay
BODYDIR=/tmp/opencode/r1314/tombstone-bodies
rm -rf "$BODYDIR"; mkdir -p "$BODYDIR"

call() {
  local label="$1"; shift
  local t0=$(date +%s.%N)
  local out
  out=$("$B" run "${COMMON[@]}" "$@" "$PROG" 2>&1)
  local t1=$(date +%s.%N)
  printf '=== %s (%.4fs) ===\n%s\n' "$label" "$(awk "BEGIN{printf \"%.4f\", $t1-$t0}")" "$out"
}
body_call() {
  local label="$1" route="$2" content="$3"
  local f="$BODYDIR/${label}.json"
  printf '%s' "$content" > "$f"
  call "$label" --route "$route" --foreign "go.json=$GJ" --body-file "$f"
}

echo "GATE4_TOMBSTONE_PROOF $(date -u +%FT%TZ)"
echo "program: $PROG (port @ b96d652 working tree R13+R14)"
echo "belay: $B (archive @ af584f4), db: $DB, gojson: $GJ"
echo "db: $RIG/data/index.db (hermetic copy of gate3 rig)"

call "before-status" --route "GET /status"
call "before-links" --route "GET /links"
call "before-sessions" --route "GET /sessions"

# Seed one session row so Sessions has a live key to tombstone.
body_call "seed-session" "POST /ingest/sessions" \
  '{"records":["{\"table\":\"sessions\",\"key\":\"journals/agent-sessions/architecture/2026-01-06-agent-session-demo.md#2026-01-06-agent-session-demo\",\"agent\":\"demo-agent\",\"date\":\"2026-01-06\",\"summary\":\"demo session for tombstone proof\",\"source_path\":\"journals/agent-sessions/architecture/2026-01-06-agent-session-demo.md\"}"]}'
call "seeded-status" --route "GET /status"
call "seeded-sessions" --route "GET /sessions"

# 1 record key purged (scoped delete_for_key List form).
body_call "purge-records-1" "POST /purge/records" \
  '{"keys":["projects/demo/alpha.md#alpha-note#project"]}'
# 1 link key purged.
body_call "purge-links-1" "POST /purge/links" \
  '{"keys":["projects/demo/alpha.md#Shared Reference.md#wikilink"]}'
# 3 requested link keys, only 1 held -> bulk delete intersects with held rows (absent keys no-op).
body_call "purge-links-3-intersect" "POST /purge/links" \
  '{"keys":["projects/demo/alpha.md#projects/demo/beta.md#wikilink","absent/link/one#wikilink","absent/link/two#wikilink"]}'
# 1 session key purged (plus 1 absent key -> intersection returns only the held hit).
body_call "purge-sessions-1-plus-absent" "POST /purge/sessions" \
  '{"keys":["journals/agent-sessions/architecture/2026-01-06-agent-session-demo.md#2026-01-06-agent-session-demo","absent/session/key"]}'
# Idempotent repeat: absent keys are a no-op (0), never an error.
body_call "purge-sessions-idempotent" "POST /purge/sessions" \
  '{"keys":["journals/agent-sessions/architecture/2026-01-06-agent-session-demo.md#2026-01-06-agent-session-demo"]}'

call "after-status" --route "GET /status"
call "after-links" --route "GET /links"
call "after-sessions" --route "GET /sessions"
call "after-ask" --route "GET /ask" --param "kind=*" --param "topic=*"
echo "GATE4_DONE $(date -u +%FT%TZ)"
