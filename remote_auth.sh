#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
if [[ ${1:-} == -h || ${1:-} == --help ]]; then
  cat <<'HELP'
Usage: ./remote_auth.sh [PENDING.credentials.json]
Run on the computer with your browser (Node.js 24+, npm ci, bash, ssh/scp).
Without a file: read the VM context, authorize locally, transfer over SSH and import.
With a file: retry an interrupted transfer without signing in again.
Defaults: REMOTE_HOST=192.168.100.133 REMOTE_USER=zhiwenxia REMOTE_PORT=22
          SERVICE_NAME=chatgpt-gateway
REMOTE_PASSWORD/SUDO_PASSWORD override the deployment defaults; empty SSH password uses keys.
AUTH_FILE defaults to ~/.config/chatgpt-gateway/pending.credentials.json.
NO_BROWSER=1 prints the local login page URL without opening a browser.
The gateway is briefly stopped during import. Successful transfer deletes the local file.
HELP
  exit 0
fi
[[ $# -le 1 ]] || { echo 'Usage: ./remote_auth.sh [PENDING.credentials.json]' >&2; exit 1; }
SERVICE_NAME=${SERVICE_NAME:-chatgpt-gateway}
REMOTE_HOST=${REMOTE_HOST:-192.168.100.133}
REMOTE_USER=${REMOTE_USER:-zhiwenxia}
REMOTE_PORT=${REMOTE_PORT:-22}
REMOTE_PASSWORD=${REMOTE_PASSWORD-123456}
SUDO_PASSWORD=${SUDO_PASSWORD-123456}
[[ $SERVICE_NAME =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo 'Invalid SERVICE_NAME' >&2; exit 1; }
[[ $REMOTE_HOST =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ && $REMOTE_USER =~ ^[a-zA-Z0-9_][a-zA-Z0-9_-]*$ && $REMOTE_PORT =~ ^[0-9]+$ ]] || { echo 'Invalid remote address/user/port' >&2; exit 1; }
for cmd in ssh scp; do command -v "$cmd" >/dev/null || { echo "Missing command: $cmd" >&2; exit 1; }; done
AUTH=()
if [[ -n $REMOTE_PASSWORD ]]; then
  command -v sshpass >/dev/null || { echo 'Install sshpass for password authentication.' >&2; exit 1; }
  export SSHPASS=$REMOTE_PASSWORD;AUTH=(sshpass -e)
fi
SSH=("${AUTH[@]}" ssh -p "$REMOTE_PORT" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)
SCP=("${AUTH[@]}" scp -P "$REMOTE_PORT" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)
TARGET="$REMOTE_USER@$REMOTE_HOST"
TRANSFER=${1:-${AUTH_FILE:-$HOME/.config/chatgpt-gateway/pending.credentials.json}}
if [[ $# == 0 ]]; then
  [[ ! -e $TRANSFER ]] || { echo "Pending credentials exist. Resume with: ./remote_auth.sh '$TRANSFER'" >&2; exit 1; }
  command -v node >/dev/null || { echo 'Node.js 24+ is required on the browser computer.' >&2; exit 1; }
  node --import "$ROOT/node_modules/tsx/dist/loader.mjs" "$ROOT/apps/gateway/src/oauth-login.ts" --help >/dev/null
else
  [[ -f $TRANSFER && ! -L $TRANSFER ]] || { echo 'Expected a regular credential file.' >&2; exit 1; }
fi
LOCAL_STAGE=$(mktemp -d)
REMOTE_STAGE=''
cleanup() {
  local status=$?
  rm -rf -- "$LOCAL_STAGE"
  if [[ -n $REMOTE_STAGE ]]; then "${SSH[@]}" "$TARGET" "rm -rf -- '$REMOTE_STAGE'" </dev/null || true; fi
  if [[ $status != 0 && -f $TRANSFER ]]; then
    echo "Credentials retained locally. Retry with: ./remote_auth.sh '$TRANSFER'" >&2
  fi
}
trap cleanup EXIT
REMOTE_STAGE=$("${SSH[@]}" "$TARGET" 'mktemp -d /tmp/gateway-auth.XXXXXXXXXX')
[[ $REMOTE_STAGE =~ ^/tmp/gateway-auth\.[a-zA-Z0-9]+$ ]] || { REMOTE_STAGE=''; echo 'Invalid remote staging path' >&2; exit 1; }
cat > "$LOCAL_STAGE/auth.sh" <<'REMOTE'
#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stage=$1
service=$2
action=$3
base="/opt/$service"
[[ -d $base/current && -f $base/.env ]] || { echo 'Deploy/start the new gateway version first.' >&2; exit 1; }
exec 9>"$base/.deploy.lock"
flock -n 9 || { echo 'Deployment or credential import is already running.' >&2; exit 1; }
compose=(docker compose --project-name "$service" --env-file "$base/.env" -f "$base/current/compose.yaml" -f "$base/current/compose.release.yaml")
if [[ $action == prepare ]]; then
  "${compose[@]}" exec -T gateway node apps/gateway/dist/oauth-context.js
  exit 0
fi
[[ $action == import ]] || exit 1
# Ensure the new importer exists before stopping the gateway.
"${compose[@]}" exec -T gateway node -e "require('node:fs').accessSync('apps/gateway/dist/oauth-import.js')"
restart() {
  local status=$?
  trap - EXIT
  rm -f -- "$stage/credentials.json"
  if ! "${compose[@]}" up -d --no-build --pull never --wait --wait-timeout 180; then
    echo 'Gateway restart failed. Inspect Compose logs before retrying.' >&2
    exit 1
  fi
  exit "$status"
}
trap restart EXIT
"${compose[@]}" stop -t 30 gateway
# The importer is the only process accessing credentials while the gateway is stopped.
"${compose[@]}" run --rm -T --no-deps --pull never gateway node apps/gateway/dist/oauth-import.js < "$stage/credentials.json"
REMOTE
"${SCP[@]}" "$LOCAL_STAGE/auth.sh" "$TARGET:$REMOTE_STAGE/auth.sh"
if [[ $# == 0 ]]; then
  printf '%s\n' "$SUDO_PASSWORD" | "${SSH[@]}" "$TARGET" \
    "sudo -S -p '' bash '$REMOTE_STAGE/auth.sh' '$REMOTE_STAGE' '$SERVICE_NAME' prepare" > "$LOCAL_STAGE/context.json"
  BROWSER_ARGS=()
  if [[ ${NO_BROWSER:-0} == 1 ]]; then BROWSER_ARGS=(--no-browser); fi
  # Never expose the SSH/sudo password to the browser or the OAuth process.
  env -u SSHPASS -u REMOTE_PASSWORD -u SUDO_PASSWORD node --import "$ROOT/node_modules/tsx/dist/loader.mjs" \
    "$ROOT/apps/gateway/src/oauth-login.ts" --context "$LOCAL_STAGE/context.json" --output "$TRANSFER" "${BROWSER_ARGS[@]}"
fi
chmod 600 "$TRANSFER"
"${SCP[@]}" "$TRANSFER" "$TARGET:$REMOTE_STAGE/credentials.json"
printf '%s\n' "$SUDO_PASSWORD" | "${SSH[@]}" "$TARGET" \
  "sudo -S -p '' bash '$REMOTE_STAGE/auth.sh' '$REMOTE_STAGE' '$SERVICE_NAME' import"
rm -- "$TRANSFER"
printf 'Authorization imported. Refresh http://%s:3000 to check status. Local transfer file removed.\n' "$REMOTE_HOST"
