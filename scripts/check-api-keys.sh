#!/usr/bin/env bash
# 외부 API 키 점검 — 키를 회전한 뒤 "진짜로 되는지"를 한 번에 확인한다.
#
#   bash scripts/check-api-keys.sh          # apps/api/.env  (개발)
#   bash scripts/check-api-keys.sh prod     # infra/.env.prod (배포)
#
# 각 키를 실제 업스트림에 1건만 요청해 본다. 키 값은 절대 출력하지 않는다.
# 공공데이터포털은 키가 틀려도 HTTP 200에 에러코드를 담아 보내므로
# 본문의 resultCode/errMsg까지 본다 — 상태코드만 보면 전부 통과로 보인다.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
case "${1:-dev}" in
  dev)  ENV_FILE="$REPO_ROOT/apps/api/.env" ;;
  prod) ENV_FILE="$REPO_ROOT/infra/.env.prod" ;;
  *) echo "사용법: $0 {dev|prod}"; exit 1 ;;
esac
[ -f "$ENV_FILE" ] || { echo "✗ $ENV_FILE 없음"; exit 1; }

echo "점검 대상: $ENV_FILE"
echo

val() { grep -E "^${1}=" "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d '\r'; }

PASS=0; FAIL=0; SKIP=0
ok()   { printf '  \033[32m✓\033[0m %-26s %s\n' "$1" "${2:-}"; PASS=$((PASS+1)); }
bad()  { printf '  \033[31m✗\033[0m %-26s %s\n' "$1" "${2:-}"; FAIL=$((FAIL+1)); }
skip() { printf '  \033[33m–\033[0m %-26s %s\n' "$1" "${2:-}"; SKIP=$((SKIP+1)); }

# 공공데이터포털 계열 응답 판정. 키 문제는 본문에 담겨 온다.
judge_public() {
  local name="$1" body="$2"
  if [ -z "$body" ]; then bad "$name" "빈 응답"; return; fi
  case "$body" in
    *SERVICE_KEY_IS_NOT_REGISTERED*|*"등록되지 않은"*|*APPLICATION_ERROR*)
      bad "$name" "키가 등록되지 않음 (SERVICE_KEY_IS_NOT_REGISTERED)";;
    *SERVICE_ACCESS_DENIED*|*"접근"*"거부"*)
      bad "$name" "해당 데이터셋 활용신청 승인 필요 (ACCESS_DENIED)";;
    *LIMITED_NUMBER_OF_SERVICE_REQUESTS*|*"운영 트래픽"*)
      bad "$name" "일일 호출 한도 초과 — 키 자체는 유효";;
    *HTTP_ROUTING_ERROR*|*"routing"*)
      bad "$name" "엔드포인트 라우팅 오류 (주소 변경 가능성)";;
    *NODATA*|*"resultCode>03"*)
      ok "$name" "응답 정상 (조건에 맞는 데이터 0건)";;
    *)
      ok "$name" "응답 정상";;
  esac
}

echo "── 유료 API (회전 1순위) ───────────────────────────────"

K="$(val ANTHROPIC_API_KEY)"
if [ -z "$K" ]; then skip "ANTHROPIC_API_KEY" "미설정"; else
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 \
    https://api.anthropic.com/v1/models \
    -H "x-api-key: $K" -H "anthropic-version: 2023-06-01")"
  case "$CODE" in
    200) ok  "ANTHROPIC_API_KEY" "HTTP 200 (토큰 소모 없음)";;
    401) bad "ANTHROPIC_API_KEY" "HTTP 401 — 키가 무효하거나 폐기됨";;
    *)   bad "ANTHROPIC_API_KEY" "HTTP $CODE";;
  esac
fi

K="$(val VOYAGE_API_KEY)"
if [ -z "$K" ]; then skip "VOYAGE_API_KEY" "미설정"; else
  MODEL="$(val VOYAGE_EMBEDDING_MODEL)"; MODEL="${MODEL:-voyage-4}"
  DIM="$(val VOYAGE_OUTPUT_DIMENSION)"; DIM="${DIM:-1024}"
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 25 \
    -X POST https://api.voyageai.com/v1/embeddings \
    -H "Authorization: Bearer $K" -H 'Content-Type: application/json' \
    --data-binary "{\"input\":[\"ping\"],\"model\":\"$MODEL\",\"input_type\":\"query\",\"output_dimension\":$DIM}")"
  case "$CODE" in
    200) ok  "VOYAGE_API_KEY" "HTTP 200 ($MODEL, ${DIM}차원)";;
    401) bad "VOYAGE_API_KEY" "HTTP 401 — 키가 무효하거나 폐기됨";;
    400) bad "VOYAGE_API_KEY" "HTTP 400 — 모델/차원 조합이 거부됨 ($MODEL, $DIM)";;
    *)   bad "VOYAGE_API_KEY" "HTTP $CODE";;
  esac
fi

echo
echo "── 공공데이터 (무료, 데이터셋별 승인 필요) ─────────────"

K="$(val BOKJIRO_API_KEY)"; [ -n "$K" ] || K="$(val PUBLIC_DATA_API_KEY)"
if [ -z "$K" ]; then skip "복지로(중앙부처 복지)" "미설정"; else
  B="$(curl -s --max-time 20 -G 'https://apis.data.go.kr/B554287/NationalWelfareInformationsV001/NationalWelfarelistV001' \
    --data-urlencode "serviceKey=$K" -d 'numOfRows=1' -d 'pageNo=1' -d 'srchKeyCode=003')"
  judge_public "복지로(중앙부처 복지)" "$B"
fi

K="$(val PUBLIC_DATA_API_KEY)"
if [ -z "$K" ]; then skip "국토부(임대주택 단지)" "미설정"; else
  B="$(curl -s --max-time 20 -G 'https://apis.data.go.kr/1613000/HWSPR04/rentalHouseGwList' \
    --data-urlencode "serviceKey=$K" -d 'brtcCode=11' -d 'signguCode=11110' -d 'numOfRows=1' -d 'pageNo=1')"
  judge_public "국토부(임대주택 단지)" "$B"
fi

K="$(val GOV24_API_KEY)"; [ -n "$K" ] || K="$(val PUBLIC_DATA_API_KEY)"
if [ -z "$K" ]; then skip "보조금24" "미설정"; else
  B="$(curl -s --max-time 20 -G 'https://api.odcloud.kr/api/gov24/v3/serviceList' \
    --data-urlencode "serviceKey=$K" -d 'page=1' -d 'perPage=1')"
  case "$B" in
    *'"currentCount"'*|*'"data"'*) ok "보조금24" "응답 정상";;
    *) judge_public "보조금24" "$B";;
  esac
fi

K="$(val LH_API_KEY)"; [ -n "$K" ] || K="$(val GOV24_API_KEY)"
if [ -z "$K" ]; then skip "LH 분양임대공고" "미설정"; else
  # LH 키는 이미 URL 인코딩된 값이라 curl이 다시 인코딩하면 안 된다(시더와 동일).
  ED="$(date +%Y%m%d)"; ST="$(date -v-60d +%Y%m%d 2>/dev/null || date -d '60 days ago' +%Y%m%d)"
  B="$(curl -s --max-time 25 "https://apis.data.go.kr/B552555/lhLeaseNoticeInfo1/lhLeaseNoticeInfo1?serviceKey=$K&PG_SZ=1&PAGE=1&UPP_AIS_TP_CD=06&PAN_ST_DT=$ST&PAN_ED_DT=$ED")"
  judge_public "LH 분양임대공고" "$B"
fi

K="$(val YOUTH_CENTER_API_KEY)"
if [ -z "$K" ]; then skip "온통청년(청년정책)" "미설정"; else
  B="$(curl -s --max-time 20 -G 'https://www.youthcenter.go.kr/go/ythip/getPlcy' \
    --data-urlencode "apiKeyNm=$K" -d 'pageNum=1' -d 'pageSize=1' -d 'rtnType=json')"
  case "$B" in
    *'"resultCode":200'*|*'"result"'*) ok "온통청년(청년정책)" "응답 정상";;
    *) bad "온통청년(청년정책)" "예상 밖 응답 (앞 80자: $(printf '%s' "$B" | tr -d '\n' | cut -c1-80))";;
  esac
fi

echo
echo "통과 $PASS / 실패 $FAIL / 미설정 $SKIP"
[ "$FAIL" -eq 0 ]
