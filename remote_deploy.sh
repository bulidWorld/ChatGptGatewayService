#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
if [[ ${1:-} == -h || ${1:-} == --help ]]; then
  cat <<'HELP'
Usage: ./remote_deploy.sh [VERSION]
Build/package locally, upload, load images and start the service in /opt/SERVICE_NAME using Docker Compose.
Defaults: REMOTE_HOST=192.168.100.133 REMOTE_USER=zhiwenxia REMOTE_PORT=22
          SERVICE_NAME=chatgpt-gateway VERSION=0.1.0
Override REMOTE_PASSWORD and SUDO_PASSWORD through the environment.
Set REMOTE_PASSWORD='' to use SSH keys/agent; SUDO_PASSWORD='' for passwordless sudo.
Local requirements: Docker, bash, tar, sha256sum, ssh, scp, sshpass (password authentication).
PLATFORM defaults to linux/amd64; set linux/arm64 for ARM servers.
No registry/npm access is needed on the remote host; Docker/Compose must be preinstalled.
Remote requirements: bash, tar, sha256sum, openssl, flock, Docker with Compose v2 supporting --wait.
HELP
  exit 0
fi
[[ $# -le 1 ]] || { echo 'Usage: ./remote_deploy.sh [VERSION]' >&2; exit 1; }
export SERVICE_NAME=${SERVICE_NAME:-chatgpt-gateway}
REMOTE_HOST=${REMOTE_HOST:-192.168.100.133}
REMOTE_USER=${REMOTE_USER:-zhiwenxia}
REMOTE_PORT=${REMOTE_PORT:-22}
REMOTE_PASSWORD=${REMOTE_PASSWORD-123456}
SUDO_PASSWORD=${SUDO_PASSWORD-123456}
[[ $SERVICE_NAME =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo 'Invalid SERVICE_NAME' >&2; exit 1; }
[[ $REMOTE_HOST =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ && $REMOTE_USER =~ ^[a-zA-Z0-9_][a-zA-Z0-9_-]*$ && $REMOTE_PORT =~ ^[0-9]+$ ]] || { echo 'Invalid remote address/user/port' >&2; exit 1; }
for cmd in ssh scp tar sha256sum; do command -v "$cmd" >/dev/null || { echo "Missing command: $cmd" >&2; exit 1; }; done
AUTH=()
if [[ -n $REMOTE_PASSWORD ]]; then
  command -v sshpass >/dev/null || { echo 'Install sshpass for password authentication.' >&2; exit 1; }
  export SSHPASS=$REMOTE_PASSWORD
  AUTH=(sshpass -e)
fi
SSH=("${AUTH[@]}" ssh -p "$REMOTE_PORT" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)
SCP=("${AUTH[@]}" scp -P "$REMOTE_PORT" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)
TARGET="$REMOTE_USER@$REMOTE_HOST"
run_with_heartbeat() {
  local label=$1
  local interval=${DEPLOY_PROGRESS_INTERVAL:-20}
  shift
  [[ $interval =~ ^[1-9][0-9]*$ ]] || interval=20
  "$@" &
  local command_pid=$! elapsed=0 status
  while kill -0 "$command_pid" 2>/dev/null; do
    sleep 1 &
    local sleep_pid=$!
    wait "$sleep_pid" || true
    if kill -0 "$command_pid" 2>/dev/null; then
      elapsed=$((elapsed + 1))
      if (( elapsed % interval == 0 )); then
        printf '[%s] still running (%ss elapsed)\n' "$label" "$elapsed" >&2
      fi
    fi
  done
  wait "$command_pid" || status=$?
  return "${status:-0}"
}
echo 'Building and packaging images locally...'
ARCHIVE=$("$ROOT/package.sh" "$@")
BASENAME=$(basename -- "$ARCHIVE")
RELEASE=${BASENAME%.tar.gz}
LOCAL_STAGE=$(mktemp -d)
REMOTE_STAGE=''
cleanup() {
  rm -rf -- "$LOCAL_STAGE"
  if [[ -n $REMOTE_STAGE ]]; then
    "${SSH[@]}" "$TARGET" "rm -rf -- '$REMOTE_STAGE'" </dev/null || true
  fi
}
trap cleanup EXIT
REMOTE_STAGE=$("${SSH[@]}" "$TARGET" 'mktemp -d /tmp/gateway-deploy.XXXXXXXXXX')
[[ $REMOTE_STAGE =~ ^/tmp/gateway-deploy\.[a-zA-Z0-9]+$ ]] || { REMOTE_STAGE=''; echo 'Invalid remote staging path' >&2; exit 1; }
cat > "$LOCAL_STAGE/install.sh" <<'REMOTE'
#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
run_with_heartbeat() {
  local label=$1
  local interval=${DEPLOY_PROGRESS_INTERVAL:-20}
  shift
  [[ $interval =~ ^[1-9][0-9]*$ ]] || interval=20
  "$@" &
  local command_pid=$! elapsed=0 status
  while kill -0 "$command_pid" 2>/dev/null; do
    sleep 1 &
    local sleep_pid=$!
    wait "$sleep_pid" || true
    if kill -0 "$command_pid" 2>/dev/null; then
      elapsed=$((elapsed + 1))
      if (( elapsed % interval == 0 )); then
        printf '[%s] still running (%ss elapsed)\n' "$label" "$elapsed" >&2
      fi
    fi
  done
  wait "$command_pid" || status=$?
  return "${status:-0}"
}
stage=$1
service=$2
release=$3
export SERVICE_NAME=$service
base="/opt/$service"
for cmd in docker openssl sha256sum tar flock; do
  command -v "$cmd" >/dev/null || { echo "Missing remote command: $cmd" >&2; exit 1; }
done
docker compose version
echo 'Checking remote Docker...'
run_with_heartbeat 'Docker daemon check' docker info >/dev/null
mkdir -p "$base/releases"
data_dir="/var/service/$service/share/sqldata"
mkdir -p "$data_dir"
codex_home="/var/service/$service/share/codex-home"
mkdir -p "$codex_home"
exec 9>"$base/.deploy.lock"
flock -n 9 || { echo 'Another deployment is running.' >&2; exit 1; }
cd "$stage"
sha256sum -c "$release.tar.gz.sha256"
[[ ! -e $base/releases/$release ]] || { echo 'Release already exists.' >&2; exit 1; }
echo 'Extracting release...'
run_with_heartbeat 'Release extraction' tar --no-same-owner -xzf "$release.tar.gz" -C "$base/releases"
path="$base/releases/$release"
expected=$(cat "$path/PLATFORM")
actual=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
[[ $expected == "$actual" ]] || { echo "Image platform $expected does not match remote Docker $actual" >&2; exit 1; }
# Load the bundled images before touching the running containers. No network access.
echo 'Loading bundled Docker images...'
run_with_heartbeat 'Docker image load' docker image load -i "$path/images.tar"
# Migrate the old Compose named volume once, only when the new directory is empty.
old_volume="${service}_gateway-data"
if docker volume inspect "$old_volume" >/dev/null 2>&1 && [[ -z $(find "$data_dir" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
  echo "Migrating existing data from Docker volume $old_volume..."
  migration_compose=(docker compose --project-name "$service" --env-file "$base/.env" -f "$path/compose.yaml" -f "$path/compose.release.yaml")
  run_with_heartbeat 'Database migration' "${migration_compose[@]}" run --rm --no-deps --pull never --user 0 -v "$old_volume:/source:ro" gateway sh -c 'cp -a /source/. /app/data/'
fi
# The gateway container runs as node (UID 1000). Ensure the bind mount is writable.
chown -R 1000:1000 "$data_dir"
chown -R 1000:1000 "$codex_home"
chmod 700 "$codex_home"
# Keep secrets across upgrades. Never copy the developer's local .env.
if [[ ! -e $base/.env ]]; then
  {
    printf 'GATEWAY_ADMIN_KEY=%s\n' "$(openssl rand -hex 32)"
    printf 'GATEWAY_ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)"
  } > "$base/.env.tmp"
  chmod 600 "$base/.env.tmp"
  mv "$base/.env.tmp" "$base/.env"
fi
compose=(docker compose --project-name "$service" --env-file "$base/.env" -f "$path/compose.yaml" -f "$path/compose.release.yaml")
previous=$(readlink -f "$base/current" 2>/dev/null || true)
if ! run_with_heartbeat 'Compose startup and health checks' "${compose[@]}" up -d --no-build --pull never --wait --wait-timeout 180; then
  echo 'Deployment failed; restoring the previous release when available.' >&2
  if [[ -n $previous && -f $previous/compose.yaml ]]; then
    run_with_heartbeat 'Rollback startup and health checks' docker compose --project-name "$service" --env-file "$base/.env" -f "$previous/compose.yaml" -f "$previous/compose.release.yaml" up -d --no-build --pull never --wait --wait-timeout 180 || echo 'Rollback failed; inspect Docker Compose logs.' >&2
  fi
  exit 1
fi
ln -sfn "$path" "$base/.current-next"
mv -Tf "$base/.current-next" "$base/current"
"${compose[@]}" ps
printf 'Deployed %s to %s/current\n' "$release" "$base"
REMOTE
run_with_heartbeat 'Uploading release to remote host' "${SCP[@]}" "$ARCHIVE" "$ARCHIVE.sha256" "$LOCAL_STAGE/install.sh" "$TARGET:$REMOTE_STAGE/"
# Password goes through stdin, never a command-line argument or an uploaded file.
printf '%s\n' "$SUDO_PASSWORD" | "${SSH[@]}" "$TARGET" \
  "sudo -S -p '' bash '$REMOTE_STAGE/install.sh' '$REMOTE_STAGE' '$SERVICE_NAME' '$RELEASE'"
printf 'Admin: http://%s:3000\nCodex API: http://%s:8787/v1\n' "$REMOTE_HOST" "$REMOTE_HOST"
