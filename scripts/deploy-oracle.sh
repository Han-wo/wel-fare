#!/usr/bin/env bash
# Oracle Always Free VM 배포 스크립트 (docs/deployment-oracle.md 참고)
#
# 단일 호스트 구성: 웹·API·DB를 VM 한 대에서 돌리고 Caddy가 한 도메인에서
# TLS를 종단한다(/api/v1/* → api, 나머지 → web).
#
# VM 안에서 실행한다.
#   bash scripts/deploy-oracle.sh up       # 최초 기동 / 재기동
#   bash scripts/deploy-oracle.sh update   # git pull + api·web 재빌드 (평상시 배포)
#   bash scripts/deploy-oracle.sh logs     # 로그 따라가기
#   bash scripts/deploy-oracle.sh check    # 헬스체크
#
# 이미지를 Mac에서 구워 온 경우(scripts/build-images-on-mac.sh) NO_BUILD=1을 붙인다.
#   NO_BUILD=1 bash scripts/deploy-oracle.sh up
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_ROOT/infra/.env.prod"
COMPOSE_FILE="$REPO_ROOT/infra/docker-compose.prod.yml"
# 호스트에 이미 공용 Caddy가 있으면 caddy를 빼고 오버레이를 얹는다.
#   SERVICES="postgres redis neo4j qdrant api web" \
#   COMPOSE_EXTRA=infra/docker-compose.shared-caddy.yml \
#   NO_BUILD=1 bash scripts/deploy-oracle.sh up
read -r -a SERVICES <<<"${SERVICES:-postgres redis neo4j qdrant api web caddy}"

# COMPOSE_EXTRA는 공백으로 구분해 여러 개를 넘길 수 있다. instB처럼
# "공용 Caddy 뒤 + 8GB 박스"면 두 개를 같이 얹어야 한다.
COMPOSE_ARGS=(-f "$COMPOSE_FILE")
for _extra in ${COMPOSE_EXTRA:-}; do
  [ -f "$REPO_ROOT/$_extra" ] || { echo "✗ $_extra 없음"; exit 1; }
  COMPOSE_ARGS+=(-f "$REPO_ROOT/$_extra")
done

dc() { docker compose --env-file "$ENV_FILE" "${COMPOSE_ARGS[@]}" "$@"; }

env_value() { grep -E "^${1}=" "$ENV_FILE" | head -1 | cut -d= -f2- || true; }

require_env() {
  [ -f "$ENV_FILE" ] || { echo "✗ $ENV_FILE 없음. infra/.env.prod.example을 복사해 채우세요."; exit 1; }
  local missing=()
  # 비어 있으면 배포가 깨지는 값만 검사한다(선택 키는 제외).
  # 임베딩은 Voyage, 대화는 Anthropic이다. OPENAI_API_KEY는 롤백용이라 필수가 아니다 —
  # 예전 목록은 정작 없으면 모든 답변이 죽는 ANTHROPIC_API_KEY를 검사하지 않았다.
  for k in DOMAIN POSTGRES_PASSWORD NEO4J_PASSWORD REDIS_PASSWORD JWT_SECRET JWT_REFRESH_SECRET \
           NEXTAUTH_SECRET ANTHROPIC_API_KEY VOYAGE_API_KEY PUBLIC_DATA_API_KEY \
           ADMIN_EMAIL ADMIN_PASSWORD; do
    grep -qE "^${k}=.+" "$ENV_FILE" || missing+=("$k")
  done
  if [ ${#missing[@]} -gt 0 ]; then
    echo "✗ .env.prod 필수값 누락: ${missing[*]}"
    echo "  비밀키 생성: openssl rand -base64 48"
    exit 1
  fi
}

# 웹 주소를 DOMAIN에서 끌어낸다. 비워두면 CORS 허용 출처가 localhost로 떨어져
# 브라우저 요청이 전부 차단되는데, 그게 가장 흔한 배포 실패였다.
# 셸 환경변수가 --env-file보다 우선하므로 export만으로 덮인다.
derive_urls() {
  local domain expected
  domain="$(env_value DOMAIN)"
  [ -n "$domain" ] || { echo "✗ DOMAIN이 비어 있습니다."; exit 1; }
  expected="https://${domain}"

  for key in WEB_URL API_PUBLIC_URL; do
    local current
    current="$(env_value "$key")"
    if [ -z "$current" ]; then
      export "$key=$expected"
      echo "  $key 미설정 → $expected 로 채움"
    elif [ "$current" != "$expected" ]; then
      echo "  ⚠️ $key=$current 가 https://$domain 과 다릅니다."
      echo "     단일 호스트 구성에서는 같아야 합니다(프론트를 다른 도메인에 둔 게 아니라면)."
    fi
  done
}

# Mac에서 구운 이미지를 docker load로 올려둔 경우 VM에서 다시 빌드하면 안 된다.
# 6~8GB 박스에서 Next.js 빌드는 돌아가던 컨테이너까지 같이 죽인다.
#   NO_BUILD=1 bash scripts/deploy-oracle.sh up
BUILD_FLAG=(--build)
if [ "${NO_BUILD:-}" = "1" ]; then
  BUILD_FLAG=()
  echo "  NO_BUILD=1 — 빌드를 건너뛰고 이미 적재된 이미지를 씁니다."
fi

case "${1:-up}" in
  up)
    require_env
    derive_urls
    dc up -d "${BUILD_FLAG[@]}" "${SERVICES[@]}"
    echo "✓ 기동 완료. 마이그레이션은 entrypoint가 자동 실행합니다."
    echo "  로그: bash scripts/deploy-oracle.sh logs"
    ;;
  update)
    require_env
    derive_urls
    git -C "$REPO_ROOT" pull
    dc up -d "${BUILD_FLAG[@]}" api web
    echo "✓ 재배포 완료 (api, web)"
    ;;
  logs) dc logs -f "${SERVICES[@]}" ;;
  check)
    require_env
    D="$(env_value DOMAIN)"
    echo "GET https://$D/api/v1/health"
    curl -fsS --max-time 15 "https://$D/api/v1/health" && echo || { echo "✗ API 헬스체크 실패"; exit 1; }
    echo "GET https://$D/  (웹)"
    curl -fsS -o /dev/null -w "  HTTP %{http_code}\n" --max-time 15 "https://$D/" \
      || { echo "✗ 웹 헬스체크 실패"; exit 1; }
    dc ps
    ;;
  *) echo "사용법: $0 {up|update|logs|check}"; exit 1 ;;
esac
