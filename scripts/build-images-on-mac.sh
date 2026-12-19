#!/usr/bin/env bash
# Mac에서 api·web 이미지를 빌드해 VM으로 넘긴다.
#
# 왜 VM에서 안 빌드하나:
#   Next.js 빌드 한 번에 2~4GB가 치솟는다. 6~8GB짜리 VM에서는 돌아가던
#   컨테이너까지 같이 죽는다. Mac(Apple Silicon)과 Ampere A1은 둘 다
#   aarch64라 Mac에서 구운 이미지가 VM에서 그대로 돈다.
#
#   bash scripts/build-images-on-mac.sh build          # 빌드 + tar 생성
#   bash scripts/build-images-on-mac.sh ship ubuntu@IP # 빌드본을 VM으로 전송
#   bash scripts/build-images-on-mac.sh all  ubuntu@IP # 둘 다
#
# VM 쪽에서는:
#   docker load < welfare-images.tar.gz
#   NO_BUILD=1 bash scripts/deploy-oracle.sh up
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_ROOT/infra/.env.prod"
COMPOSE_FILE="$REPO_ROOT/infra/docker-compose.prod.yml"
OUT="${OUT:-$REPO_ROOT/welfare-images.tar.gz}"
IMAGES=(welfare-ai/api:latest welfare-ai/web:latest)

env_value() { grep -E "^${1}=" "$ENV_FILE" | head -1 | cut -d= -f2- || true; }

build() {
  [ -f "$ENV_FILE" ] || { echo "✗ $ENV_FILE 없음"; exit 1; }
  docker info >/dev/null 2>&1 || { echo "✗ 도커가 안 떠 있습니다 (OrbStack/Docker Desktop 실행)"; exit 1; }

  # NEXT_PUBLIC_*은 빌드 시점에 번들에 박힌다. 여기서 안 채우면 localhost가
  # 박힌 채로 구워져, VM에 올려도 브라우저가 localhost:3001로 API를 찾는다.
  # deploy-oracle.sh의 derive_urls와 같은 규칙이다.
  local domain; domain="$(env_value DOMAIN)"
  [ -n "$domain" ] || { echo "✗ .env.prod의 DOMAIN이 비어 있습니다. 먼저 채우세요."; exit 1; }
  export WEB_URL API_PUBLIC_URL
  WEB_URL="$(env_value WEB_URL)";          [ -n "$WEB_URL" ]        || WEB_URL="https://$domain"
  API_PUBLIC_URL="$(env_value API_PUBLIC_URL)"; [ -n "$API_PUBLIC_URL" ] || API_PUBLIC_URL="https://$domain"
  echo "  빌드에 박히는 주소: $WEB_URL"

  # Ampere A1은 aarch64다. Mac이 Apple Silicon이면 기본값과 같지만 명시해 둔다.
  export DOCKER_DEFAULT_PLATFORM=linux/arm64

  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" build api web
  echo "  이미지 저장 → $OUT"
  docker save "${IMAGES[@]}" | gzip > "$OUT"
  ls -lh "$OUT" | awk '{print "  크기: "$5}'
}

ship() {
  local target="${1:?사용법: $0 ship ubuntu@HOST}"
  [ -f "$OUT" ] || { echo "✗ $OUT 없음. 먼저 build 하세요."; exit 1; }
  echo "  전송 → $target"
  # scp/rsync는 오사카 구간에서 30~60MB쯤에 끊긴다(2026-12-19 실측).
  # 이어 보내기 + md5 대조를 하는 전용 스크립트를 쓴다.
  bash "$REPO_ROOT/scripts/send-large-file.sh" "$OUT" "$target" "~"
  echo "  적재 (VM에서 docker load)"
  ssh "$target" "docker load < ~/$(basename "$OUT") && rm -f ~/$(basename "$OUT")"
  echo "✓ 완료. VM에서: NO_BUILD=1 bash scripts/deploy-oracle.sh up"
}

case "${1:-all}" in
  build) build ;;
  ship)  ship "${2:-}" ;;
  all)   build; ship "${2:-}" ;;
  *) echo "사용법: $0 {build|ship <ubuntu@HOST>|all <ubuntu@HOST>}"; exit 1 ;;
esac
