#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
if [[ ${1:-} == -h || ${1:-} == --help ]]; then
  cat <<'HELP'
Usage: ./package.sh [VERSION]
Build and export complete Docker images for offline deployment, plus a SHA-256 checksum.
Environment: SERVICE_NAME (chatgpt-gateway), VERSION (0.1.0), OUTPUT_DIR (./dist/packages).
PLATFORM defaults to linux/amd64; it must match the deployment host.
Build host needs Docker and access to base images/npm (or populated build caches).
The archive includes runtime/dependencies inside images, but excludes credentials and runtime data.
HELP
  exit 0
fi
[[ $# -le 1 ]] || { echo 'Usage: ./package.sh [VERSION]' >&2; exit 1; }
SERVICE_NAME=${SERVICE_NAME:-chatgpt-gateway}
VERSION=${1:-${VERSION:-0.1.0}}
[[ $SERVICE_NAME =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo 'Invalid SERVICE_NAME' >&2; exit 1; }
[[ $VERSION =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || { echo 'Invalid VERSION' >&2; exit 1; }
[[ ${#VERSION} -le 100 ]] || { echo 'VERSION must be at most 100 characters' >&2; exit 1; }
PLATFORM=${PLATFORM:-linux/amd64}
[[ $PLATFORM == linux/amd64 || $PLATFORM == linux/arm64 ]] || { echo 'PLATFORM must be linux/amd64 or linux/arm64' >&2; exit 1; }
for cmd in docker tar sha256sum; do command -v "$cmd" >/dev/null || { echo "Missing command: $cmd" >&2; exit 1; }; done
docker info >/dev/null
TIMESTAMP=$(date -u +%Y%m%dT%H%M%SZ)
RELEASE="${SERVICE_NAME}-${VERSION}-${TIMESTAMP}"
OUTPUT_DIR=${OUTPUT_DIR:-$ROOT/dist/packages}
mkdir -p -- "$OUTPUT_DIR"
OUTPUT_DIR=$(cd -- "$OUTPUT_DIR" && pwd)
ARCHIVE="$OUTPUT_DIR/$RELEASE.tar.gz"
[[ ! -e $ARCHIVE ]] || { echo "Archive already exists: $ARCHIVE" >&2; exit 1; }
STAGE=$(mktemp -d)
trap 'rm -rf -- "$STAGE"' EXIT
mkdir "$STAGE/$RELEASE"
# All application code and npm dependencies are built into these images locally.
GATEWAY_IMAGE="$SERVICE_NAME-gateway:$VERSION-$TIMESTAMP"
ADMIN_IMAGE="$SERVICE_NAME-admin:$VERSION-$TIMESTAMP"
docker build --platform "$PLATFORM" --target gateway -t "$GATEWAY_IMAGE" "$ROOT" >&2
docker build --platform "$PLATFORM" --target admin -t "$ADMIN_IMAGE" "$ROOT" >&2
docker image save -o "$STAGE/$RELEASE/images.tar" "$GATEWAY_IMAGE" "$ADMIN_IMAGE" >&2
cp "$ROOT/compose.yaml" "$ROOT/.env.example" "$ROOT/README.md" "$STAGE/$RELEASE/"
mkdir -p "$STAGE/$RELEASE/docs"
cp "$ROOT/docs/server-codex-quota.md" "$STAGE/$RELEASE/docs/"
printf '%s\n' "$PLATFORM" > "$STAGE/$RELEASE/PLATFORM"
printf 'SERVICE_NAME=%s\nVERSION=%s\nBUILD_TIMESTAMP=%s\nRELEASE=%s\n' \
  "$SERVICE_NAME" "$VERSION" "$TIMESTAMP" "$RELEASE" > "$STAGE/$RELEASE/RELEASE"
printf 'services:\n  gateway:\n    image: %s\n    pull_policy: never\n    platform: %s\n  admin:\n    image: %s\n    pull_policy: never\n    platform: %s\n' \
  "$GATEWAY_IMAGE" "$PLATFORM" "$ADMIN_IMAGE" "$PLATFORM" \
  > "$STAGE/$RELEASE/compose.release.yaml"
tar -C "$STAGE" -czf "$STAGE/package.tar.gz" "$RELEASE"
mv "$STAGE/package.tar.gz" "$ARCHIVE"
(cd "$OUTPUT_DIR" && sha256sum "$RELEASE.tar.gz" > "$RELEASE.tar.gz.sha256")
echo "Packaged $RELEASE" >&2
# stdout is the machine-readable path consumed by remote_deploy.sh.
printf '%s\n' "$ARCHIVE"
