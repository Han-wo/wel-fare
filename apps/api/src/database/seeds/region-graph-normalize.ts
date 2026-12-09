/**
 * Region 노드 정규화 — 쪼개진 지역 노드를 코드 기준 하나로 합친다.
 *
 * 왜 필요한가. 시더 네 개가 Region을 두 가지 방식으로 MERGE해 왔다.
 *   youth-policy / applyhome  → MERGE (r:Region {code})   (name 없음)
 *   local-welfare / rental    → MERGE (r:Region {name})   (code 없음)
 *
 * 그 결과 같은 지역이 노드 두 개로 갈렸고, 읽기 쿼리가 한쪽만 보기 때문에
 * 실측(2026-12-09)으로 이런 일이 벌어졌다.
 *   - HousingComplex-[:LOCATED_IN]->Region 31,089건 중 code를 가진 노드 0건
 *     → housing-graph의 `r.code = $sidoCode`가 한 건도 매칭되지 않았다.
 *       지역을 설정한 사용자는 임대주택 단지 결과가 항상 0건이었다.
 *   - Region {code:'11'}에 매칭되는 정책 865건 중 name이 있는 건 0건
 *     → policy-graph의 `collect(DISTINCT r.name)`이 늘 비어서 지역 가점이
 *       한 번도 작동하지 않았다.
 *
 * 시더는 이제 전부 code로 MERGE하고 name을 함께 쓰도록 고쳤지만, 증분 동기화는
 * 변경된 레코드만 다시 쓴다(임대주택은 시군구별 7일 체크포인트까지 있다).
 * 그래서 기존 노드는 이 스크립트로 한 번 수렴시킨다.
 *
 * 멱등하다. 여러 번 돌려도 결과가 같다.
 *
 * 실행: pnpm db:normalize:region-graph
 */
import neo4j from 'neo4j-driver';
import {
  canonicalSidoCode,
  getSidoCode,
  getSidoName,
  SIDO_CODES,
} from '@welfare-ai/shared-utils';
import { getRequiredEnv } from '../../common/env.util';

const driver = neo4j.driver(
  getRequiredEnv('NEO4J_URI'),
  neo4j.auth.basic(getRequiredEnv('NEO4J_USERNAME'), getRequiredEnv('NEO4J_PASSWORD')),
);

interface RegionRow {
  id: number;
  code: string | null;
  name: string | null;
}

async function loadRegions(): Promise<RegionRow[]> {
  const session = driver.session();
  try {
    const res = await session.run(
      'MATCH (r:Region) RETURN id(r) AS id, r.code AS code, r.name AS name',
    );
    return res.records.map((rec) => ({
      id: (rec.get('id') as { toNumber(): number }).toNumber(),
      code: (rec.get('code') as string | null) ?? null,
      name: (rec.get('name') as string | null) ?? null,
    }));
  } finally {
    await session.close();
  }
}

/** 노드가 수렴해야 할 대표 코드. 못 정하면 null — 손대지 않는다. */
function targetCode(row: RegionRow): string | null {
  if (row.code) {
    const canonical = canonicalSidoCode(row.code);
    return SIDO_CODES[canonical] ? canonical : null;
  }
  if (row.name) {
    const resolved = getSidoCode(row.name);
    return resolved ? canonicalSidoCode(resolved) : null;
  }
  return null;
}

/**
 * srcId의 관계를 dstId로 옮기고 srcId를 지운다.
 *
 * 관계 종류를 미리 읽어서 타입별로 APOC 없이 재생성한다. 방향과 타입을 보존해야
 * 하므로 양방향을 따로 처리한다.
 */
async function mergeNode(srcId: number, dstId: number): Promise<number> {
  const session = driver.session();
  let moved = 0;
  try {
    const typesRes = await session.run(
      `
      MATCH (src) WHERE id(src) = $srcId
      MATCH (src)-[rel]-()
      RETURN DISTINCT type(rel) AS relType,
             CASE WHEN startNode(rel) = src THEN 'out' ELSE 'in' END AS dir
      `,
      { srcId },
    );

    for (const rec of typesRes.records) {
      const relType = rec.get('relType') as string;
      const dir = rec.get('dir') as 'in' | 'out';
      // relType은 위 쿼리가 돌려준 기존 관계 타입이라 외부 입력이 아니다.
      const pattern =
        dir === 'out' ? `(src)-[rel:${relType}]->(other)` : `(other)-[rel:${relType}]->(src)`;
      const recreate =
        dir === 'out' ? `(dst)-[:${relType}]->(other)` : `(other)-[:${relType}]->(dst)`;
      const res = await session.run(
        `
        MATCH (src) WHERE id(src) = $srcId
        MATCH (dst) WHERE id(dst) = $dstId
        MATCH ${pattern}
        WITH src, dst, other, rel
        MERGE ${recreate}
        DELETE rel
        RETURN count(*) AS moved
        `,
        { srcId, dstId },
      );
      moved += Number(res.records[0]?.get('moved') ?? 0);
    }

    // 이름 유일성 제약 때문에 src를 먼저 지운 뒤 dst에 이름을 쓴다.
    await session.run('MATCH (src) WHERE id(src) = $srcId DETACH DELETE src', { srcId });
  } finally {
    await session.close();
  }
  return moved;
}

async function setCodeAndName(id: number, code: string, name: string): Promise<void> {
  const session = driver.session();
  try {
    await session.run('MATCH (r) WHERE id(r) = $id SET r.code = $code, r.name = $name', {
      id,
      code,
      name,
    });
  } finally {
    await session.close();
  }
}

async function main(): Promise<void> {
  console.log('🔧 Region 노드 정규화');

  const rows = await loadRegions();
  console.log(`   현재 Region 노드 ${rows.length}개`);

  const skipped: RegionRow[] = [];
  const byCode = new Map<string, RegionRow[]>();
  for (const row of rows) {
    const code = targetCode(row);
    if (!code) {
      skipped.push(row);
      continue;
    }
    const bucket = byCode.get(code);
    if (bucket) bucket.push(row);
    else byCode.set(code, [row]);
  }

  let merged = 0;
  let movedRels = 0;
  let updated = 0;

  for (const [code, bucket] of [...byCode.entries()].sort()) {
    const name = getSidoName(code);
    // 이미 대표 코드를 들고 있는 노드를 남긴다. 없으면 아무거나 하나를 승격한다.
    const keep = bucket.find((row) => row.code === code) ?? bucket[0];

    for (const row of bucket) {
      if (row.id === keep.id) continue;
      movedRels += await mergeNode(row.id, keep.id);
      merged++;
    }

    if (keep.code !== code || keep.name !== name) {
      await setCodeAndName(keep.id, code, name);
      updated++;
    }
    console.log(
      `   ${code} ${name} — 노드 ${bucket.length}개${bucket.length > 1 ? ' → 1개' : ''}`,
    );
  }

  console.log(
    `\n✅ 합친 노드 ${merged}개, 옮긴 관계 ${movedRels}개, 코드·이름 보정 ${updated}개`,
  );

  if (skipped.length > 0) {
    console.warn(`⚠️  코드를 정할 수 없어 건너뛴 노드 ${skipped.length}개:`);
    for (const row of skipped.slice(0, 20)) {
      console.warn(`     id=${row.id} code=${row.code ?? '-'} name=${row.name ?? '-'}`);
    }
  }

  // 검증 — 남은 노드가 전부 code와 name을 갖고 있어야 한다.
  const session = driver.session();
  try {
    const res = await session.run(
      `
      MATCH (r:Region)
      RETURN count(*) AS total,
             count(r.code) AS withCode,
             count(r.name) AS withName
      `,
    );
    const rec = res.records[0];
    const total = Number(rec.get('total'));
    const withCode = Number(rec.get('withCode'));
    const withName = Number(rec.get('withName'));
    console.log(`   검증: 노드 ${total}개 / code ${withCode}개 / name ${withName}개`);

    const dangling = await session.run(
      `
      MATCH (h:HousingComplex)-[:LOCATED_IN]->(r:Region)
      WHERE r.code IS NULL
      RETURN count(*) AS n
      `,
    );
    console.log(`   검증: code 없는 Region을 가리키는 단지 관계 ${Number(dangling.records[0]?.get('n') ?? 0)}개`);
  } finally {
    await session.close();
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await driver.close();
  });
