#!/usr/bin/env bash
# 오사카 A1은 상시 품귀라 셰이프 변경이 "Out of host capacity"로 거절된다.
# 자리는 누군가 인스턴스를 지우거나 줄일 때 불규칙하게 난다 — 사람이 눌러서
# 맞추기 어렵다. 그래서 될 때까지 백그라운드로 두드린다.
#
# 켜진 인스턴스에 대한 변경은 실패해도 아무 일이 없다(에러만 돌아오고 서비스는
# 계속 돈다 — 2026-12-19에 수동으로 여러 번 실패시켜 확인했다). 공짜로 뽑는 셈이다.
#
# ⚠️ 성공하면 인스턴스가 1~2분 재부팅된다. 컨테이너는 restart 정책으로 돌아오지만
#    그 사이 서비스는 끊긴다. 빌드·배포 중에는 돌리지 말 것.
#
#   bash scripts/oci-resize-retry.sh                 # 기본값으로 시작
#   nohup bash scripts/oci-resize-retry.sh >/dev/null 2>&1 &   # 백그라운드
#     (say가 이미 로그에 tee하므로 stdout은 버린다 — 안 그러면 두 줄씩 쌓인다)
#   MEM=12 bash scripts/oci-resize-retry.sh          # 목표 메모리만 바꿔서
#   INSTANCE_ID=ocid1... OCPUS=2 MEM=16 bash ...     # 다른 인스턴스
set -uo pipefail   # -e 를 빼는 건 의도적이다. 실패가 정상 경로다.

PROFILE="${OCI_PROFILE:-welfare}"
# 기본 대상은 instance-20260728-1604 (2 OCPU / 8 GB, FD-2).
INSTANCE_ID="${INSTANCE_ID:-ocid1.instance.oc1.ap-osaka-1.anvwsljra2sxsvaczto6sedelguejaxru6us4a4ewtlo3coovo3n7r6dc5aa}"
OCPUS="${OCPUS:-2}"
MEM="${MEM:-16}"
INTERVAL="${INTERVAL:-300}"        # 초. 너무 짧으면 API를 때리기만 한다.
MAX_TRIES="${MAX_TRIES:-0}"        # 0 = 무한
LOG="${LOG:-$HOME/.oci/resize-retry.log}"

export SUPPRESS_LABEL_WARNING=True

say() { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a "$LOG"; }

current_shape() {
  oci compute instance get --instance-id "$INSTANCE_ID" --profile "$PROFILE" \
    --query 'data."shape-config".{o:ocpus,m:"memory-in-gbs"}' --raw-output 2>/dev/null
}

say "시작 — 목표 ${OCPUS} OCPU / ${MEM} GB, ${INTERVAL}초 간격"
say "현재 $(current_shape)"

try=0
while :; do
  try=$((try + 1))
  out="$(oci compute instance update \
          --instance-id "$INSTANCE_ID" \
          --shape-config "{\"ocpus\":${OCPUS},\"memoryInGBs\":${MEM}}" \
          --profile "$PROFILE" --force 2>&1)"
  rc=$?

  if [ $rc -eq 0 ]; then
    say "✅ 성공 (${try}번째) — ${OCPUS} OCPU / ${MEM} GB. 인스턴스가 재부팅됩니다."
    say "$(current_shape)"
    exit 0
  fi

  if grep -qiE 'out of (host )?capacity|OutOfCapacity' <<<"$out"; then
    say "… ${try}번째 실패: 용량 없음. ${INTERVAL}초 후 재시도"
  else
    # 용량 외의 에러는 재시도해도 안 풀린다(권한·잘못된 셰이프 등). 멈춘다.
    say "✗ ${try}번째 실패 — 용량 문제가 아닙니다. 중단합니다:"
    say "$out"
    exit 1
  fi

  [ "$MAX_TRIES" -gt 0 ] && [ "$try" -ge "$MAX_TRIES" ] && { say "최대 시도 도달. 종료"; exit 2; }
  sleep "$INTERVAL"
done
