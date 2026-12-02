/**
 * 시군구 순회 순서.
 *
 * 왜 필요한가: data.go.kr은 일일 요청 한도가 있어서 250개 시군구를 한 번에
 * 다 돌 수 없다. 지역 코드 순으로 돌면 한도에 걸릴 때마다 뒤쪽 시도
 * (전남·경북·제주…)가 통째로 비고, 다음 실행도 같은 순서라 영영 안 들어온다.
 * 실제로 그렇게 돼서 서울 7,202 / 전남 0 처럼 시도별 23.9배 편차가 생겼다.
 *
 * 시도별로 하나씩 돌아가며 뽑으면 중간에 끊겨도 모든 시도가 고르게 채워진다.
 * 공공 서비스에서 지역 편차는 데이터 품질 문제가 아니라 형평성 문제다.
 */
export function roundRobinByProvince<T extends { brtcCode: string }>(regions: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const r of regions) {
    const g = groups.get(r.brtcCode);
    if (g) g.push(r);
    else groups.set(r.brtcCode, [r]);
  }

  const buckets = [...groups.values()];
  const out: T[] = [];
  const longest = buckets.reduce((max, b) => Math.max(max, b.length), 0);

  for (let i = 0; i < longest; i++) {
    for (const bucket of buckets) {
      if (i < bucket.length) out.push(bucket[i]);
    }
  }

  return out;
}
