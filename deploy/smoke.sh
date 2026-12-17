#!/usr/bin/env bash
# End-to-end check of the demo stack (compose.yaml) next to the dashboard's dev stack. Both must
# be up:
#
#   (cd ../dashboard-v2 && docker compose -f compose.dev.yml up -d --build)
#   NODE_AUTH_TOKEN=$(gh auth token) docker compose up -d --build
#   deploy/smoke.sh
#
# Logs in at the dashboard's mock system manager, places a model through the admin API, chats
# with it through /v1 (chat and a decision request) using a fresh API key, routes "auto" by topic
# with the semantic scheduler strategy, checks the UI proxy chain through the dashboard and cleans
# up. The scheduler setting is restored on exit, also when a check fails. Leftovers of an interrupted run (names starting with "smoke-") are removed first.
#
# Needs bash, curl and jq. Ports follow compose.yaml and the dashboard's compose.dev.yml.
set -euo pipefail

admin="http://127.0.0.1:${OOA_ADMIN_PORT:-8096}/admin/v1"
public="http://127.0.0.1:${OOA_PORT:-8095}"
login_url="http://localhost:${MOCK_API_PORT:-10010}/api/auth/login"
dashboard="http://localhost:${DASHBOARD_PORT:-8080}"
user="${SMOKE_USER:-Admin}"
password="${SMOKE_PASSWORD:-Admin}"
timeout="${SMOKE_TIMEOUT:-120}"

command -v jq >/dev/null || { echo "smoke: FAIL: jq is required" >&2; exit 1; }

tmp=$(mktemp -d)
# Set once the semantic check has read the scheduler setting; the trap puts it back so a failed
# run does not leave the stack routing by a classifier that is about to be deleted.
saved_scheduler=""
restore_scheduler() {
  [ -n "$saved_scheduler" ] || return 0
  curl -fsS -o /dev/null -X PUT -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    --data "$(jq -nc --argjson s "$saved_scheduler" '{scheduler: $s}')" "$admin/settings" ||
    echo "smoke: WARNING: could not restore the scheduler setting: $saved_scheduler" >&2
  saved_scheduler=""
}
cleanup() {
  local rc=$?
  set +e
  restore_scheduler
  rm -rf "$tmp"
  exit "$rc"
}
trap cleanup EXIT

fail() { echo "smoke: FAIL: $*" >&2; exit 1; }
step() { echo "smoke: $*"; }

# call METHOD URL [JSON body] [extra curl args...]: sets status and body. Never fails by
# itself, so every check states the status it expects.
call() {
  local method=$1 url=$2 data=${3:-}
  shift $(( $# < 3 ? $# : 3 ))
  local args=(-sS -X "$method" -o "$tmp/body" -w '%{http_code}' "$@")
  [ -n "$data" ] && args+=(-H 'Content-Type: application/json' --data "$data")
  status=$(curl "${args[@]}" "$url") || status=000
  body=$(cat "$tmp/body" 2>/dev/null || true)
}

# expect STATUS WHAT: fails unless the last call answered STATUS.
expect() {
  [ "$status" = "$1" ] || fail "$2: HTTP $status, want $1: $body"
}

# wait_for DESCRIPTION COMMAND...: retries COMMAND until it succeeds or the timeout passes.
wait_for() {
  local what=$1 end=$(( $(date +%s) + timeout ))
  shift
  until "$@"; do
    [ "$(date +%s)" -lt "$end" ] || fail "$what not reached after ${timeout}s (last: HTTP $status $body)"
    sleep 2
  done
}

up() { call GET "$1"; [ "$status" = 200 ]; }
wait_for "public listener" up "$public/readyz"

step "logging in as $user at the mock system manager"
call POST "$login_url" "$(jq -nc --arg u "$user" --arg p "$password" '{username: $u, password: $p}')"
expect 200 "login"
token=$(jq -r '.token // empty' <<<"$body")
[ -n "$token" ] || fail "login returned no token: $body"
bearer=(-H "Authorization: Bearer $token")

# The admin calls below all carry the dashboard token.
acall() { local m=$1 u=$2 d=${3:-}; call "$m" "$admin$u" "$d" "${bearer[@]}"; }

acall GET /me
expect 200 "GET /me"
[ "$(jq -r '.name' <<<"$body")" = "$user" ] && [ "$(jq -r '.admin' <<<"$body")" = true ] ||
  fail "/me is not $user as admin: $body"
step "admin API knows us: $body"

step "removing leftovers of earlier runs"
acall GET /deployments
expect 200 "GET /deployments"
for id in $(jq -r '.deployments[] | select(.model_name | startswith("smoke-")) | .id' <<<"$body"); do
  acall DELETE "/deployments/$id"
  [ "$status" = 202 ] || [ "$status" = 404 ] || fail "removing stale deployment $id: HTTP $status $body"
done
no_smoke_deployments() {
  acall GET /deployments
  [ "$status" = 200 ] && [ "$(jq '[.deployments[] | select(.model_name | startswith("smoke-"))] | length' <<<"$body")" = 0 ]
}
wait_for "stale deployments removed" no_smoke_deployments
acall GET /models
for id in $(jq -r '.models[] | select(.name | startswith("smoke-")) | .id' <<<"$body"); do
  acall DELETE "/models/$id"
  expect 204 "removing stale model $id"
done
acall GET /keys
for id in $(jq -r '.keys[] | select(.name | startswith("smoke-")) | .id' <<<"$body"); do
  acall DELETE "/keys/$id"
  expect 204 "revoking stale key $id"
done

acall GET /nodes
expect 200 "GET /nodes"
[ "$(jq '.nodes | length' <<<"$body")" = 3 ] || fail "want 3 nodes: $body"
[ "$(jq '[.nodes[] | select(.modelpack_csi | not)] | length' <<<"$body")" = 1 ] ||
  fail "want exactly one node without the modelpack driver: $body"
cluster=$(jq -r '[.nodes[] | select(.modelpack_csi)][0].cluster' <<<"$body")
good=$(jq -r '[.nodes[] | select(.modelpack_csi)][0].name' <<<"$body")
plain=$(jq -r '[.nodes[] | select(.modelpack_csi | not)][0].name' <<<"$body")
step "nodes: 3 ($plain lacks the driver), deploying on $cluster/$good"

name="smoke-$(date +%s)"
acall POST /models "$(jq -nc --arg n "$name" '{name: $n, reference: "registry.example/models/smoke:1", memory_mb: 1024, capabilities: ["chat", "decisions"]}')"
expect 201 "POST /models"
model=$(jq -r '.id' <<<"$body")
step "model $name created ($model)"

acall POST /deployments "$(jq -nc --arg m "$model" --arg c "$cluster" --arg n "$plain" '{model_id: $m, cluster: $c, node: $n}')"
expect 422 "deploying on $plain, which has no modelpack driver"
step "deploying on $plain is refused: $(jq -r '.error.message' <<<"$body")"

acall POST /deployments "$(jq -nc --arg m "$model" --arg c "$cluster" --arg n "$good" '{model_id: $m, cluster: $c, node: $n}')"
expect 201 "POST /deployments"
deployment=$(jq -r '.id' <<<"$body")
ready() {
  acall GET /deployments
  local state
  state=$(jq -r --arg id "$deployment" '.deployments[] | select(.id == $id) | .state' <<<"$body")
  [ "$state" != failed ] || fail "deployment failed: $body"
  [ "$state" = ready ]
}
wait_for "deployment $deployment ready" ready
step "deployment $deployment is ready"

acall POST /keys "$(jq -nc --arg n "$name" '{name: $n}')"
expect 201 "POST /keys"
key_id=$(jq -r '.key.id' <<<"$body")
secret=$(jq -r '.secret' <<<"$body")
key=(-H "Authorization: Bearer $secret")
step "API key $key_id created"

call GET "$public/v1/models"
expect 401 "GET /v1/models without a key"
call GET "$public/v1/models" "" "${key[@]}"
expect 200 "GET /v1/models"
for id in "$name" auto; do
  jq -e --arg id "$id" 'any(.data[]; .id == $id)' <<<"$body" >/dev/null || fail "/v1/models lacks $id: $body"
done
step "/v1/models lists $name and auto"

call POST "$public/v1/chat/completions" \
  "$(jq -nc --arg m "$name" '{model: $m, messages: [{role: "user", content: "hello smoke"}]}')" "${key[@]}"
expect 200 "non-streaming chat with $name"
reply=$(jq -r '.choices[0].message.content // empty' <<<"$body")
[ -n "$reply" ] || fail "chat answer has no content: $body"
[ "$(jq -r '.model' <<<"$body")" = "$name" ] || fail "chat answered for another model: $body"
step "chat with $name: \"$reply\""

call POST "$public/v1/systemone" \
  "$(jq -nc --arg m "$name" '{model: $m, state: "smoke ticket", questions: {pick: {type: "choice", instructions: "which?", criteria: {a: null, b: "the second"}}}}')" "${key[@]}"
expect 200 "systemone with $name"
jq -e '.answers.pick | .type == "choice" and (.choice | IN("a", "b"))' <<<"$body" >/dev/null ||
  fail "systemone answer has no decision: $body"
jq -e --arg id "$name" 'any(.data[]; .id == $id and (.capabilities | index("decisions")))' <<<"$(curl -sS "$public/v1/models" "${key[@]}")" >/dev/null ||
  fail "/v1/models does not show the decisions capability of $name"
step "systemone with $name: $(jq -c '.answers.pick.probabilities' <<<"$body")"

call POST "$public/v1/chat/completions" \
  '{"model":"auto","stream":true,"messages":[{"role":"user","content":"hello smoke"}]}' "${key[@]}" -N
expect 200 "streaming chat with auto"
chunks=$(grep -c '^data: {' <<<"$body" || true)
[ "$chunks" -ge 2 ] || fail "expected several SSE chunks: $body"
grep -q '^data: \[DONE\]' <<<"$body" || fail "stream did not end with [DONE]: $body"
step "streaming chat with auto: $chunks chunks and [DONE]"

call POST "$public/v1/chat/completions" '{"model":"no-such-model","messages":[{"role":"user","content":"x"}]}' "${key[@]}"
expect 404 "chat with an unknown model"
[ "$(jq -r '.error.code' <<<"$body")" = model_not_found ] && [ "$(jq -r '.error.type' <<<"$body")" = invalid_request_error ] ||
  fail "unknown model error is not OpenAI-shaped: $body"
step "unknown model: 404 model_not_found"

call GET "$public/admin/v1/models" "" "${bearer[@]}"
expect 404 "admin API on the public port"
step "admin API is not served on the public port"

call GET "$dashboard/addon-assets/openai-api/mf-manifest.json"
expect 200 "addon manifest through the dashboard"
call GET "$dashboard/addon-assets/openai-api/api/v1/me" "" "${bearer[@]}"
expect 200 "admin API through the dashboard and the addon UI"
[ "$(jq -r '.name' <<<"$body")" = "$user" ] || fail "/me through the dashboard: $body"
step "dashboard -> addon UI -> admin API chain works"

# Semantic routing: two more models say what they are good at (labels), the existing model
# classifies, and "auto" has to follow the topic. The nodes are the ones found above; the two
# models go on different nodes with the driver (memory is no concern on the fake, host ports come
# from the server's allocator). Other auto models of a user's stack only add candidates for the
# default domain, so the topic prompts below stay clear of the words "general" and "everything".
acall GET /settings
expect 200 "GET /settings"
saved_scheduler=$(jq -c '.scheduler' <<<"$body")
jq -e '.strategies | index("semantic")' <<<"$body" >/dev/null || fail "no semantic strategy: $body"
modelpack_nodes=$(curl -sS "${bearer[@]}" "$admin/nodes" | jq -r '[.nodes[] | select(.modelpack_csi)] | map(.cluster + " " + .name) | .[]')
[ -n "$modelpack_nodes" ] || fail "no node with the modelpack driver"

routed_ids=()
routed_model() { # DOMAIN: creates smoke-<ts>-DOMAIN labelled domains=DOMAIN and deploys it on the n-th driver node
  local domain=$1 n=$2 node_line mid did
  node_line=$(sed -n "${n}p" <<<"$modelpack_nodes")
  [ -n "$node_line" ] || node_line=$(sed -n 1p <<<"$modelpack_nodes")
  acall POST /models "$(jq -nc --arg n "$name-$domain" --arg d "$domain" \
    '{name: $n, reference: "registry.example/models/smoke:1", memory_mb: 1024, capabilities: ["chat"], auto: true, labels: {domains: $d}}')"
  expect 201 "POST /models $name-$domain"
  mid=$(jq -r '.id' <<<"$body")
  acall POST /deployments "$(jq -nc --arg m "$mid" --arg c "${node_line% *}" --arg n "${node_line#* }" '{model_id: $m, cluster: $c, node: $n}')"
  expect 201 "POST /deployments for $name-$domain"
  did=$(jq -r '.id' <<<"$body")
  routed_ids+=("$mid:$did")
}
routed_model code 1
routed_model legal 2
deployment_ready() {
  acall GET /deployments
  local state
  state=$(jq -r --arg id "$1" '.deployments[] | select(.id == $id) | .state' <<<"$body")
  [ "$state" != failed ] || fail "deployment $1 failed: $body"
  [ "$state" = ready ]
}
for pair in "${routed_ids[@]}"; do
  wait_for "deployment ${pair#*:} ready" deployment_ready "${pair#*:}"
done
step "routed models $name-code and $name-legal are ready"

# The fake classifier answers a choice with the option whose name or description words occur in
# the prompt, so these descriptions and prompts are written to match.
semantic=$(jq -nc --arg c "$name" '{scheduler: {strategy: "semantic", config: {
  classifier: $c,
  default_domain: "general",
  domains: {
    code: "programming, debugging, shell commands",
    legal: "contracts, regulations, compliance",
    general: "everything else"
  }}}}')
acall PUT /settings "$semantic"
expect 200 "PUT /settings with the semantic strategy"
[ "$(jq -r '.scheduler.strategy' <<<"$body")" = semantic ] || fail "strategy did not change: $body"
step "scheduler strategy is semantic, classifier $name"

code_prompt="Help me with debugging this python function, it throws an exception"
legal_prompt="Does this clause breach our compliance obligations under the regulations?"
chat_message() { jq -nc --arg p "$1" '{model: "auto", messages: [{role: "user", content: $p}]}'; }

call POST "$public/v1/chat/completions" "$(chat_message "$code_prompt")" "${key[@]}"
expect 200 "auto chat about code"
[ "$(jq -r '.model' <<<"$body")" = "$name-code" ] || fail "code prompt went to $(jq -r '.model' <<<"$body"), want $name-code: $body"
step "auto chat about code was served by $name-code"

call POST "$public/v1/chat/completions" "$(chat_message "$legal_prompt")" "${key[@]}"
expect 200 "auto chat about legal matters"
[ "$(jq -r '.model' <<<"$body")" = "$name-legal" ] || fail "legal prompt went to $(jq -r '.model' <<<"$body"), want $name-legal: $body"
step "auto chat about legal matters was served by $name-legal"

acall POST /scheduler/explain "$(jq -nc --arg p "$legal_prompt" '{api: "chat.completions", body: {messages: [{role: "user", content: $p}]}}')"
expect 200 "POST /scheduler/explain"
[ "$(jq -r '.strategy' <<<"$body")" = semantic ] || fail "explain is not about the semantic strategy: $body"
[ "$(jq -r '.order[0].model' <<<"$body")" = "$name-legal" ] || fail "explain does not rank $name-legal first: $body"
step "explain: $(jq -c '[.steps[] | "\(.name): \(.detail)"]' <<<"$body")"

previous=$saved_scheduler
restore_scheduler
acall GET /settings
expect 200 "GET /settings after restoring"
[ "$(jq -c '.scheduler' <<<"$body")" = "$previous" ] || fail "scheduler setting not restored: $body, want $previous"
step "scheduler setting restored"

for pair in "${routed_ids[@]}"; do
  acall DELETE "/deployments/${pair#*:}"
  expect 202 "DELETE /deployments/${pair#*:}"
done
routed_gone() {
  acall GET /deployments
  [ "$status" = 200 ] && [ "$(jq --arg p "$name-" '[.deployments[] | select(.model_name | startswith($p))] | length' <<<"$body")" = 0 ]
}
wait_for "routed deployments removed" routed_gone
for pair in "${routed_ids[@]}"; do
  acall DELETE "/models/${pair%%:*}"
  expect 204 "DELETE /models/${pair%%:*}"
done
step "routed models and deployments removed"

acall DELETE "/deployments/$deployment"
expect 202 "DELETE /deployments/$deployment"
gone() {
  acall GET /deployments
  [ "$status" = 200 ] && [ "$(jq --arg id "$deployment" '[.deployments[] | select(.id == $id)] | length' <<<"$body")" = 0 ]
}
wait_for "deployment $deployment removed" gone
step "deployment removed"

acall DELETE "/keys/$key_id"
expect 204 "DELETE /keys/$key_id"
call GET "$public/v1/models" "" "${key[@]}"
expect 401 "GET /v1/models with the revoked key"
step "revoked key is refused"

acall DELETE "/models/$model"
expect 204 "DELETE /models/$model"
echo "smoke: ok"
