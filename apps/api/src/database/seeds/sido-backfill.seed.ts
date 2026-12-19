/**
 * gov24로 적재된 정책의 sidoCodes를 소관기관명에서 다시 뽑아 채운다.
 *
 * 왜 필요한가: gov24 시드가 sidoCodes를 ['ALL']로 하드코딩하고 있었다.
 * gov24는 지역 코드를 따로 주지 않고 소관기관명("부산광역시 / 주택정책과")
 * 으로만 알려주는데 그걸 읽지 않았다. 그 결과 지자체 정책이 전국 정책으로
 * 섞여 지역 필터가 반쪽이 됐다 — 실측 2026-12-19 기준 gov24 9,413건 전부가
 * ALL이고 그중 6,195건이 실제로는 지자체 정책이었다. "지역: 경기도"로
 * 걸러도 부산·충남·강원 정책이 그대로 나왔다.
 *
 * 시드는 고쳤지만 이미 들어간 행은 그대로라, 재수집 없이 DB만 고친다.
 * 공공데이터 일일 호출 한도를 태우지 않는 게 핵심이다.
 *
 *   pnpm --filter @welfare-ai/api db:seed:sido-backfill
 *   DRY_RUN=1 ...   # 바꾸지 않고 건수만 센다
 */
import { DataSource } from 'typeorm';
import { sidoCodeFromOrgName } from '@welfare-ai/shared-utils';

const DRY_RUN = process.env.DRY_RUN === '1';
const BATCH = 500;

async function main() {
  const ds = new DataSource({
    type: 'postgres',
    url: process.env.DATABASE_URL,
    synchronize: false,
    logging: false,
  });
  await ds.initialize();

  try {
    // 'ALL' 한 칸만 들어 있는 행만 손댄다. 지역 코드가 이미 있는 행은
    // 다른 시드가 제대로 넣은 것이므로 건드리지 않는다.
    const rows: Array<{ id: string; provider: string | null }> = await ds.query(
      `select id, provider from policies
        where "sidoCodes" = ARRAY['ALL']::text[] and provider is not null`,
    );
    console.log(`대상 ${rows.length}건 (sidoCodes = {ALL} 이고 소관기관명이 있는 정책)`);

    const updates = new Map<string, string[]>();
    for (const row of rows) {
      const code = sidoCodeFromOrgName(row.provider);
      if (code) updates.set(row.id, [code]);
    }
    console.log(`  그중 시도를 뽑아낸 것 ${updates.size}건`);
    console.log(`  못 뽑은 것 ${rows.length - updates.size}건 — 중앙부처·공공기관이라 ALL 유지`);

    if (DRY_RUN) {
      console.log('DRY_RUN=1 — 실제 변경 없이 종료합니다.');
      return;
    }

    // 코드별로 묶어 한 번에 갱신한다. 행마다 UPDATE를 날리면 6천 번이 된다.
    const byCode = new Map<string, string[]>();
    for (const [id, codes] of updates) {
      const key = codes[0];
      const list = byCode.get(key) ?? [];
      list.push(id);
      byCode.set(key, list);
    }

    let done = 0;
    for (const [code, ids] of byCode) {
      for (let i = 0; i < ids.length; i += BATCH) {
        const chunk = ids.slice(i, i + BATCH);
        await ds.query(
          `update policies set "sidoCodes" = ARRAY[$1]::text[] where id = ANY($2::uuid[])`,
          [code, chunk],
        );
        done += chunk.length;
      }
      console.log(`  ${code} → ${ids.length}건`);
    }
    console.log(`완료. ${done}건 갱신`);

    const [after] = await ds.query(
      `select count(*) filter (where 'ALL' = any("sidoCodes")) as all_count,
              count(*) as total
         from policies`,
    );
    console.log(`검산: 전체 ${after.total}건 중 ALL ${after.all_count}건`);
  } finally {
    await ds.destroy();
  }
}

main().catch((error) => {
  console.error('sido 백필 실패:', error);
  process.exit(1);
});
