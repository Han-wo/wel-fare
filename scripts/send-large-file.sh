#!/usr/bin/env bash
# 끊겨도 이어 보내는 파일 전송.
#
# 왜 필요한가: 맥 → 오사카 A1 구간에서 큰 파일을 보내면 30~60MB 부근에서
# ssh가 "ssh_packet_write_poll: Result too large"로 죽는다(2026-12-19 실측,
# scp·rsync 모두 동일). 이미지 묶음 193MB, 데이터 덤프 966MB를 보내야 하는데
# 한 번에 가는 걸 기대할 수 없다.
#
# cat >> 는 받은 순서대로 쓰므로 중간에 끊겨도 서버 파일은 항상 올바른 앞부분이다.
# 그래서 서버가 가진 크기를 물어보고 그 뒤부터 다시 밀어 넣으면 된다.
# 끝나면 md5로 대조한다 — 이어 붙이기는 검증 없이 믿으면 안 된다.
#
#   bash scripts/send-large-file.sh <로컬파일> <user@host> [원격디렉터리]
set -uo pipefail

SRC="${1:?사용법: $0 <로컬파일> <user@host> [원격디렉터리]}"
HOST="${2:?사용법: $0 <로컬파일> <user@host> [원격디렉터리]}"
# 원격 경로는 원격 셸이 펼치도록 따옴표 없이 넘긴다(~ 를 쓰려면 이래야 한다).
# 그래서 공백이 든 경로·파일명은 지원하지 않는다.
REMOTE_DIR="${3:-.}"
TRIES="${TRIES:-60}"

[ -f "$SRC" ] || { echo "✗ $SRC 없음"; exit 1; }
BASE="$(basename "$SRC")"
DST="$REMOTE_DIR/$BASE"
TOTAL="$(stat -f %z "$SRC" 2>/dev/null || stat -c %s "$SRC")"
SSH=(ssh -o ConnectTimeout=10 -o BatchMode=yes -o ServerAliveInterval=15)

echo "→ $HOST:$DST  ($TOTAL 바이트)"
for i in $(seq 1 "$TRIES"); do
  have="$("${SSH[@]}" "$HOST" "stat -c %s $DST 2>/dev/null || echo 0")" || have=0
  have="${have//[^0-9]/}"; : "${have:=0}"
  printf '[%2d] %d / %d  (%d%%)\n' "$i" "$have" "$TOTAL" "$(( have * 100 / TOTAL ))"
  [ "$have" -ge "$TOTAL" ] && break
  # 서버가 더 많이 가지고 있으면 앞부분이 아니다 — 지우고 처음부터.
  if [ "$have" -gt "$TOTAL" ]; then
    echo "    원격 파일이 더 큽니다. 지우고 처음부터 보냅니다."
    "${SSH[@]}" "$HOST" "rm -f $DST"; continue
  fi
  tail -c +$((have + 1)) "$SRC" | "${SSH[@]}" "$HOST" "cat >> $DST" \
    || echo "    …끊김. 이어서 재시도"
done

local_md5="$(md5 -q "$SRC" 2>/dev/null || md5sum "$SRC" | cut -d' ' -f1)"
remote_md5="$("${SSH[@]}" "$HOST" "md5sum $DST | cut -d' ' -f1")"
if [ "$local_md5" = "$remote_md5" ]; then
  echo "✓ 전송 완료, md5 일치 ($local_md5)"
else
  echo "✗ md5 불일치 — 로컬 $local_md5 / 원격 $remote_md5"
  exit 1
fi
