#!/usr/bin/env bash
# 로컬에 쌓인 데이터를 오라클 VM으로 그대로 옮긴다.
#
# 왜 재시딩이 아니라 이관인가:
#   - Neo4j 데이터 노드(Policy/WelfareFacility/HousingComplex ~110k)를 만드는
#     코드는 12개 데이터 시드 안에만 있다. db:seed:neo4j는 온톨로지 스키마
#     (seed-graph.cypher)만 넣는다 — 즉 "Postgres에서 그래프 재생성" 경로가 없다.
#     그래프를 되살리려면 공공데이터 API를 처음부터 다시 긁어야 한다.
#   - Qdrant는 chunk-backfill로 Postgres에서 재생성할 수 있지만 전체 재임베딩
#     (코퍼스 ~83M 토큰)이 붙는다.
#   - 재시딩은 공공데이터 일일 호출 한도도 하루치 통째로 태운다.
#   - 반면 덤프 총량은 ~0.9GB다. 옮기는 쪽이 모든 면에서 싸다.
#
# 덤프는 data_sync_logs의 syncedAt까지 보존하므로, VM의 야간 크론(02:00 KST)이
# 전체 재수집이 아니라 증분으로 이어받는다. 재시딩하면 이 기준점이 날아간다.
#
# 사용법:
#   (맥에서)  bash scripts/migrate-data-to-vm.sh dump
#   (옮기기)  scp -r <출력디렉터리> ubuntu@<VM>:~/welfare-data/
#   (VM에서)  bash scripts/migrate-data-to-vm.sh restore ~/welfare-data
set -euo pipefail

COMPOSE_FILE="infra/docker-compose.prod.yml"
# 프로덕션 컴포즈는 비밀번호를 .env.prod에서 읽는다. --env-file 없이 올리면
# POSTGRES_PASSWORD 등이 빈 값이 되어 복원이 엉뚱한 데서 깨진다.
ENV_FILE="${ENV_FILE:-infra/.env.prod}"
# 공백으로 구분한 추가 오버레이. 복원에는 보통 restore(Qdrant 포트 개방)와
# 박스 크기에 맞는 상한 오버레이를 같이 넘긴다.
#   COMPOSE_EXTRA="infra/docker-compose.small-box.yml infra/docker-compose.restore.yml"
COMPOSE_EXTRA="${COMPOSE_EXTRA:-}"
PG_CONTAINER="welfare_postgres"
QDRANT_CONTAINER="welfare_qdrant"
NEO4J_CONTAINER="welfare_neo4j"
QDRANT_URL="${QDRANT_URL:-http://localhost:6333}"
COLLECTIONS=(welfare_policies welfare_facilities)
# compose의 neo4j 이미지와 같아야 한다 — 덤프는 메이저가 다르면 적재되지 않는다.
NEO4J_IMAGE="neo4j:5.26-community"

log()  { printf '\033[36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[경고]\033[0m %s\n' "$*"; }
die()  { printf '\033[31m[실패]\033[0m %s\n' "$*" >&2; exit 1; }

require_container() {
  docker inspect "$1" >/dev/null 2>&1 || die "컨테이너 $1 이 없습니다. 먼저 기동하세요."
}

# 컨테이너에 실제로 붙어 있는 볼륨 이름을 꺼낸다 — compose 프로젝트명 접두사가
# 환경마다 달라서 이름을 박아두면 틀린다.
volume_of() {
  docker inspect "$1" --format \
    '{{range .Mounts}}{{if eq .Destination "'"$2"'"}}{{.Name}}{{end}}{{end}}'
}

pg_password() {
  docker inspect "$PG_CONTAINER" --format \
    '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^POSTGRES_PASSWORD=//p' | head -1
}

# ─────────────────────────────── DUMP ───────────────────────────────
do_dump() {
  local out="${1:-welfare-data-$(date +%Y%m%d-%H%M)}"
  mkdir -p "$out"
  out="$(cd "$out" && pwd)"
  log "출력 디렉터리: $out"

  require_container "$PG_CONTAINER"
  require_container "$QDRANT_CONTAINER"
  require_container "$NEO4J_CONTAINER"

  # 1) Postgres — 논리 덤프. 아키텍처·마이너버전 무관하게 복원된다.
  log "Postgres 덤프 중..."
  docker exec "$PG_CONTAINER" pg_dump -U welfare -d welfare_ai -Fc -Z6 > "$out/postgres.dump"
  log "  → $(du -h "$out/postgres.dump" | cut -f1)"

  # 2) Qdrant — 스냅샷 API. dense·sparse 벡터와 payload 인덱스까지 보존한다
  #    (재생성하면 임베딩을 다시 돌려야 한다).
  for c in "${COLLECTIONS[@]}"; do
    log "Qdrant 스냅샷 생성: $c"
    local name
    name=$(curl -fsS -X POST "$QDRANT_URL/collections/$c/snapshots" \
      | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["name"])')
    log "  내려받는 중: $name"
    curl -fsS "$QDRANT_URL/collections/$c/snapshots/$name" -o "$out/$c.snapshot"
    log "  → $(du -h "$out/$c.snapshot" | cut -f1)"
    # 원본 쪽 스냅샷은 볼륨을 계속 차지하므로 지운다.
    curl -fsS -X DELETE "$QDRANT_URL/collections/$c/snapshots/$name" >/dev/null || \
      warn "스냅샷 $name 삭제 실패 — 볼륨에 남아 있습니다."
  done

  # 3) Neo4j — 커뮤니티 에디션은 온라인 덤프를 지원하지 않는다. 잠깐 멈춘다.
  #    실측(2026-12-14): 중단 13초, 덤프 53MB(스토어 355MiB에서 압축),
  #    재기동 후 헬시까지 3초. 적재본과 원본이 노드 105,861 / 관계 156,086 /
  #    인덱스 13 / 제약 11 까지 전부 일치하는 것을 확인했다.
  #    덤프를 뜨는 컨테이너(5.26.35)와 스토어를 만든 쪽(5.26.27)의 패치가
  #    달라도 적재된다 — 메이저·마이너만 맞으면 된다.
  local vol
  vol=$(volume_of "$NEO4J_CONTAINER" /data)
  [ -n "$vol" ] || die "Neo4j /data 볼륨을 찾지 못했습니다."
  log "Neo4j 중지 후 덤프 (볼륨: $vol)"
  docker stop "$NEO4J_CONTAINER" >/dev/null
  # system DB는 받지 않는다 — 계정은 NEO4J_AUTH로 새로 세팅된다.
  docker run --rm -v "$vol:/data" -v "$out:/dumps" "$NEO4J_IMAGE" \
    neo4j-admin database dump neo4j --to-path=/dumps --overwrite-destination=true
  docker start "$NEO4J_CONTAINER" >/dev/null
  log "  Neo4j 재기동됨 → $(du -h "$out/neo4j.dump" 2>/dev/null | cut -f1)"

  cat > "$out/MANIFEST.txt" <<EOF
생성: $(date '+%Y-%m-%d %H:%M:%S %Z')
소스 아키텍처: $(docker exec "$PG_CONTAINER" uname -m)
Postgres: $(docker exec "$PG_CONTAINER" psql -U welfare -d welfare_ai -tAc 'select version()' | cut -c1-40)
Qdrant:   $(curl -fsS "$QDRANT_URL/" | python3 -c 'import sys,json;print(json.load(sys.stdin)["version"])')
Neo4j:    $(docker exec "$NEO4J_CONTAINER" neo4j --version 2>/dev/null | tail -1)
EOF

  echo
  log "완료. 총 $(du -sh "$out" | cut -f1)"
  ls -lh "$out"
  echo
  echo "다음: scp -r \"$out\" ubuntu@<VM_IP>:~/welfare-data"
}

# ────────────────────────────── RESTORE ──────────────────────────────
do_restore() {
  local src="${1:?복원할 디렉터리를 지정하세요}"
  src="$(cd "$src" && pwd)"
  [ -f "$src/postgres.dump" ] || die "$src/postgres.dump 가 없습니다."
  [ -f "$COMPOSE_FILE" ] || die "$COMPOSE_FILE 이 없습니다. 저장소 루트에서 실행하세요."
  [ -f "$src/MANIFEST.txt" ] && { echo; cat "$src/MANIFEST.txt"; echo; }

  # api를 띄우기 전에 복원해야 한다. api 엔트리포인트가 마이그레이션과 관리자
  # 시드를 돌리기 때문에, 먼저 띄우면 복원과 스키마가 충돌한다.
  log "데이터 저장소만 기동 (api/web 제외)"
  local -a cargs=()
  [ -f "$ENV_FILE" ] && cargs+=(--env-file "$ENV_FILE")
  cargs+=(-f "$COMPOSE_FILE")
  local extra
  for extra in $COMPOSE_EXTRA; do
    [ -f "$extra" ] || die "$extra 가 없습니다."
    cargs+=(-f "$extra")
  done
  docker compose "${cargs[@]}" up -d postgres neo4j qdrant redis

  log "헬스체크 대기..."
  for _ in $(seq 60); do
    docker inspect "$PG_CONTAINER" --format '{{.State.Health.Status}}' 2>/dev/null \
      | grep -q healthy && break
    sleep 2
  done

  # 1) Postgres
  log "Postgres 복원 중..."
  docker exec -i "$PG_CONTAINER" pg_restore -U welfare -d welfare_ai \
    --clean --if-exists --no-owner --single-transaction < "$src/postgres.dump"
  log "  policies 행 수: $(docker exec "$PG_CONTAINER" psql -U welfare -d welfare_ai -tAc \
    'select count(*) from policies')"

  # 2) Qdrant — 컬렉션이 이미 있으면 업로드가 거부되므로 먼저 비운다.
  for c in "${COLLECTIONS[@]}"; do
    [ -f "$src/$c.snapshot" ] || { warn "$c.snapshot 없음 — 건너뜀"; continue; }
    log "Qdrant 복원: $c ($(du -h "$src/$c.snapshot" | cut -f1))"
    curl -fsS -X DELETE "$QDRANT_URL/collections/$c" >/dev/null || true
    curl -fsS -X POST "$QDRANT_URL/collections/$c/snapshots/upload?priority=snapshot" \
      -H 'Content-Type: multipart/form-data' \
      -F "snapshot=@$src/$c.snapshot" \
      | python3 -c 'import sys,json;r=json.load(sys.stdin);print("  결과:",r.get("status"))'
    curl -fsS "$QDRANT_URL/collections/$c" \
      | python3 -c 'import sys,json;r=json.load(sys.stdin)["result"];print("  포인트:",r["points_count"],"상태:",r["status"])'
  done

  # 3) Neo4j
  if [ -f "$src/neo4j.dump" ]; then
    local vol
    vol=$(volume_of "$NEO4J_CONTAINER" /data)
    [ -n "$vol" ] || die "Neo4j /data 볼륨을 찾지 못했습니다."
    log "Neo4j 중지 후 복원 (볼륨: $vol)"
    docker stop "$NEO4J_CONTAINER" >/dev/null
    docker run --rm -v "$vol:/data" -v "$src:/dumps" "$NEO4J_IMAGE" \
      neo4j-admin database load neo4j --from-path=/dumps --overwrite-destination=true
    docker start "$NEO4J_CONTAINER" >/dev/null
    log "  Neo4j 재기동됨"
  else
    warn "neo4j.dump 없음 — 그래프는 비어 있습니다."
  fi

  echo
  log "데이터 복원 완료. 이제 애플리케이션을 올리세요:"
  echo "    bash scripts/deploy-oracle.sh up"
}

case "${1:-}" in
  dump)    shift; do_dump "${1:-}" ;;
  restore) shift; do_restore "${1:-}" ;;
  *) cat <<EOF
사용법:
  bash scripts/migrate-data-to-vm.sh dump [출력디렉터리]   # 맥에서
  bash scripts/migrate-data-to-vm.sh restore <디렉터리>    # VM에서

실측(2026-12-14): Postgres 14MB + Qdrant 899MB + Neo4j 53MB = 966MB
(Neo4j /data 614MB 중 514MB는 트랜잭션 로그라 덤프에 안 들어간다)
덤프·복원 모두 실제로 돌려 원본과 일치를 확인했다.
EOF
     exit 1 ;;
esac
