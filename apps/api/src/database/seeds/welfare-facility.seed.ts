/**
 * 한국사회보장정보원 사회복지시설정보 → Qdrant + Neo4j 적재 시더
 *
 * 실행: ts-node --transpile-only src/database/seeds/welfare-facility.seed.ts
 *
 * ⚠️ 2026-12 상류 API 교체
 * 예전에는 `sclWlfrFcltInfoInqirService1/getNFcltBizInqire`를 호출했다. 12-03
 * 야간 동기화에서 403(SERVICE_KEY_IS_NOT_REGISTERED), 12-04부터는 400
 * (NO_OPENAPI_SERVICE_ERROR / returnReasonCode 12 = "해당 오픈API 서비스가
 * 없거나 폐기됨")이 떴다. Service1 전체가 폐기되고 Service2로 올라갔으며,
 * 오퍼레이션 이름에도 전부 `2` 접미사가 붙었다.
 *
 * 그런데 예전 오퍼레이션 getNFcltBizInqire는 원래 "시설통신요금관련
 * (정보통신협회전용)"이다. 후속판 getNFcltBizInqire2는 사업자번호(fcltBiz)
 * 조회용으로 우리 키에는 NO DATA FOUND(resultCode 40)를 돌려준다. 즉 예전에
 * 이 오퍼레이션으로 전국 목록이 나왔던 건 사실상 우연이었다. 지금의 올바른
 * 목록 오퍼레이션은 getFcltListInfoInqire2다.
 *
 * 목록 오퍼레이션에는 주소·전화가 없고, 기본정보 오퍼레이션
 * (getFcltByBassInfoInqire2)에 있다. 두 오퍼레이션은 totalCount가 같고
 * 페이지별 순서도 동일하지만, 인덱스로 맞추지 않고 srvInstId로 join한다.
 */
import axios from 'axios';
import { embedDocuments } from '../../common/embedding';
import { FACILITY_COLLECTION } from '../../common/qdrant-collections';
import { recordSeedRun } from './sync-log.util';
import { assertCollected } from './seed-guard.util';
import './http-agent'; // axios keepAlive 글로벌 적용
import * as xml2js from 'xml2js';
import { QdrantClient } from '@qdrant/js-client-rest';
import neo4j from 'neo4j-driver';
import { ensureNeo4jConstraints } from './neo4j-constraints';
import { getRequiredAnyEnv, getRequiredEnv } from '../../common/env.util';
import {
  buildIncrementalSyncPlan,
  makeSyncHash,
  type PreparedSyncItem,
} from './incremental-sync.util';
import { buildQdrantVectors } from '../../common/sparse-vector';

// ── 설정 ─────────────────────────────────────────────────
const API_KEY = getRequiredAnyEnv([
  'BOKJIRO_API_KEY',
  'PUBLIC_DATA_API_KEY',
]);
const BASE_URL = 'https://apis.data.go.kr/B554287/sclWlfrFcltInfoInqirService2';
const LIST_OP = 'getFcltListInfoInqire2'; // 시설 목록정보 조회
const BASIC_OP = 'getFcltByBassInfoInqire2'; // 시설별 기본정보 조회
// 상류가 numOfRows를 100으로 캡한다(1000을 요청해도 100이 온다).
const PAGE_SIZE = 100;
const EMBED_BATCH = 100;
const EMBED_CONCURRENCY = 3; // 동시에 처리할 배치 수 (BATCH 100 * CONCURRENCY 3 = 라운드당 300)
const FETCH_CONCURRENCY = 5; // 페이지당 요청 2건이라 예전(10)의 절반으로 잡는다
const FETCH_ATTEMPTS = 3;
// 고아 정리를 실행하기 위한 최소 수집률. 부분 수집 상태로 정리를 돌리면
// 받지 못한 시설이 통째로 지워진다.
const SWEEP_MIN_COVERAGE = 0.95;
// 정책과 분리된 전용 컬렉션. 시설은 주소록이라 정책 검색 공간을
// 차지하면 안 된다(qdrant-collections 참고).
const COLLECTION = FACILITY_COLLECTION;

const qdrant = new QdrantClient({
  url: process.env.QDRANT_URL ?? 'http://localhost:6333',
  apiKey: process.env.QDRANT_API_KEY,
});
const neo4jDriver = neo4j.driver(
  process.env.NEO4J_URI ?? 'bolt://localhost:7687',
  neo4j.auth.basic(
    process.env.NEO4J_USERNAME ?? 'neo4j',
    getRequiredEnv('NEO4J_PASSWORD'),
  ),
);

// ── 타입 ─────────────────────────────────────────────────
interface FacilityItem {
  /**
   * 식별자는 srvInstId(서비스기관ID)를 쓴다. 목록 응답 실측에서 fcltCd는
   * 18%가 태그 자체가 없었고(41,493건 기준 약 7,400건), 빈 코드로 포인트
   * ID를 만들면 그 전부가 한 포인트에 겹쳐 쓰인다. srvInstId는 100% 있고
   * 페이지 안에서 중복도 없었다.
   */
  srvInstId: string;
  fcltCd: string;
  fcltKindCd: string;
  fcltKindNm: string;
  fcltNm: string;
  jrsdSggNm: string;
  jrsdSggCd: string;
  /**
   * jrsdSggNm("서울특별시 동대문구")의 첫 토큰. 시설 검색을 사용자 지역으로
   * 좁히는 유일한 축이다 — jrsdSggCd로 맞출 수 없는 이유는
   * vector-retrieval.service.ts의 facilitySidoNames 주석 참고.
   */
  sidoNm: string;
  address: string;
  telNo: string;
  zipCode: string;
  homepage: string;
  corpName: string;
  establishedAt: string;
}

type PreparedFacility = PreparedSyncItem<FacilityItem>;

// ── 유틸 ─────────────────────────────────────────────────
function formatDate(raw: string): string {
  if (!/^\d{8}$/.test(raw)) return '';
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
}

function buildPageContent(f: FacilityItem): string {
  const lines = [
    `[정책명] ${f.fcltKindNm} - ${f.fcltNm}`,
    `[유형] 사회복지시설`,
    `[시설종류] ${f.fcltKindNm}`,
    `[시설명] ${f.fcltNm}`,
  ];
  // 지역은 전국 균형을 맞추는 축이다. 예전 본문에는 지역이 아예 없어
  // "우리 동네 복지관" 류 질문에 쓸 수 없었다.
  if (f.jrsdSggNm) lines.push(`[관할] ${f.jrsdSggNm}`);
  if (f.address) lines.push(`[주소] ${f.address}`);
  if (f.telNo) lines.push(`[전화] ${f.telNo}`);
  if (f.corpName) lines.push(`[운영법인] ${f.corpName}`);
  const established = formatDate(f.establishedAt);
  if (established) lines.push(`[설립일] ${established}`);
  if (f.fcltCd) lines.push(`[시설코드] ${f.fcltCd}`);
  // 예전에는 여기에
  //   [신청링크] https://www.socialservice.or.kr:444/.../view.do?p_sn=<fcltCd>
  // 를 넣었다. 실측 결과 p_sn에 아무 값을 넣어도(없는 코드 포함) 응답
  // 본문이 바이트 단위로 같다 — 시설별 페이지가 아니다. 근거 문서에 박힌
  // 링크는 answer-grounding의 링크 캐비엇도 통과하므로, 사용자는 검증된
  // 신청 페이지로 읽는다. 상류가 주는 홈페이지 주소만 싣는다.
  if (f.homepage) lines.push(`[홈페이지] ${f.homepage}`);
  return lines.join('\n');
}

function facilityPointId(srvInstId: string): number {
  let hash = 5381;
  const key = `facility_${srvInstId}`;
  for (let i = 0; i < key.length; i++) {
    hash = ((hash << 5) + hash + key.charCodeAt(i)) & 0x7fffffff;
  }
  return (hash + 1_500_000_000) % 2_147_483_647;
}

// ── API 호출 ─────────────────────────────────────────────
async function parseXml(xml: string): Promise<Record<string, unknown>> {
  return xml2js.parseStringPromise(xml, { explicitArray: false, trim: true });
}

function text(value: unknown): string {
  if (value == null) return '';
  // xml2js는 빈 엘리먼트를 {} 로 준다. String({})는 "[object Object]"가 되므로 막는다.
  if (typeof value === 'object') return '';
  return String(value).trim();
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 한 오퍼레이션의 한 페이지를 읽는다. 실패하면 던진다 — 예전에는 여기서
 * 빈 배열을 돌려줘서, 중간 페이지 하나가 터져도 그 100건만 조용히 빠진
 * 채로 동기화가 성공 처리됐다. 고아 정리까지 붙은 지금은 그 조용한 누락이
 * 곧 삭제가 된다.
 */
async function fetchPage(
  operation: string,
  pageNo: number,
): Promise<{ total: number; rows: Array<Record<string, unknown>> }> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    try {
      const { data } = await axios.get(`${BASE_URL}/${operation}`, {
        params: { serviceKey: API_KEY, pageNo, numOfRows: PAGE_SIZE },
        timeout: 20000,
        // XML 문자열 그대로 받는다. axios가 임의로 파싱하면 아래 분기가 꼬인다.
        responseType: 'text',
        transformResponse: [(raw: string) => raw],
      });

      // ⚠️ 이 API는 XML만 반환한다(_type=json을 붙여도 XML이 온다).
      // local-welfare.seed.ts도 같은 함정을 겪었다.
      const parsed = await parseXml(data as string);
      const body = parsed.response as Record<string, unknown> | undefined;
      if (!body) {
        throw new Error(
          `${operation}: 예상과 다른 응답(XML 아님): ${String(data).slice(0, 200)}`,
        );
      }
      const header = (body.header ?? {}) as Record<string, unknown>;
      const resultCode = text(header.resultCode);
      // 03/40은 NODATA — 정상 응답이다. 그 밖의 비정상 코드는 던진다.
      if (resultCode && !['00', '03', '40'].includes(resultCode)) {
        throw new Error(
          `${operation}: 상류 오류 resultCode=${resultCode} ${text(header.resultMsg)}`,
        );
      }
      const bodyContent = (body.body ?? {}) as Record<string, unknown>;
      const total = parseInt(text(bodyContent.totalCount) || '0', 10);
      const rawItems = (bodyContent.items as Record<string, unknown> | undefined)?.item;
      if (!rawItems) return { total, rows: [] };
      const arr = Array.isArray(rawItems) ? rawItems : [rawItems];
      return { total, rows: arr as Array<Record<string, unknown>> };
    } catch (error) {
      lastError = error;
      if (attempt === FETCH_ATTEMPTS) break;
      await sleep(800 * attempt);
    }
  }

  throw new Error(
    `${operation} ${pageNo}페이지 수집 실패: ${(lastError as Error)?.message ?? String(lastError)}`,
  );
}

/**
 * 목록 + 기본정보를 같은 페이지 번호로 함께 읽어 srvInstId로 합친다.
 * 기본정보가 비어 있는 시설은 주소·전화 없이 싣는다 — 목록에만 있는
 * 시설을 통째로 버리는 쪽이 더 나쁘다.
 */
async function fetchFacilityPage(
  pageNo: number,
): Promise<{ total: number; items: FacilityItem[] }> {
  const [list, basic] = await Promise.all([
    fetchPage(LIST_OP, pageNo),
    fetchPage(BASIC_OP, pageNo),
  ]);

  const basicById = new Map<string, Record<string, unknown>>();
  for (const row of basic.rows) {
    const id = text(row.srvInstId);
    if (id) basicById.set(id, row);
  }

  const items: FacilityItem[] = [];
  for (const row of list.rows) {
    const srvInstId = text(row.srvInstId);
    if (!srvInstId) continue; // 식별자 없는 레코드는 안정적으로 적재할 수 없다
    const detail = basicById.get(srvInstId) ?? {};
    const jrsdSggNm = text(row.jrsdSggNm);
    const addr = [text(detail.fcltAddr), text(detail.fcltDtl_1Addr)]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    items.push({
      srvInstId,
      fcltCd: text(row.fcltCd) || text(detail.fcltCd),
      fcltKindCd: text(row.fcltKindCd),
      fcltKindNm: text(row.fcltKindNm),
      fcltNm: text(row.fcltNm) || text(detail.fcltNm),
      jrsdSggNm,
      jrsdSggCd: text(row.jrsdSggCd),
      sidoNm: jrsdSggNm.split(/\s+/)[0] ?? '',
      address: addr,
      telNo: text(detail.fcltTelNo) || text(detail.fcltTelNo2),
      zipCode: text(detail.fcltZipcd),
      homepage: text(detail.homepageAddr),
      corpName: text(detail.cprNm),
      establishedAt: text(detail.estbDe),
    });
  }

  return { total: list.total, items };
}

// ── 임베딩 ─────────────────────────────────────────────
async function embedTexts(texts: string[]): Promise<number[][]> {
  // 공급자·차원·배치는 common/embedding.ts가 단독으로 정한다.
  return embedDocuments(texts);
}

function prepareFacilities(items: FacilityItem[]): PreparedFacility[] {
  return items.map((item) => {
    const policyId = `facility_${item.srvInstId}`;
    const content = buildPageContent(item);
    return {
      item,
      policyId,
      graphId: item.srvInstId,
      content,
      syncHash: makeSyncHash({ policyId, content, kindCode: item.fcltKindCd }),
    };
  });
}

// ── Qdrant upsert (with retry) ────────────────────────────────────────
async function upsertToQdrant(facilities: PreparedFacility[], embeddings: number[][]): Promise<void> {
  const points = facilities.map(({ item: f, policyId, content, syncHash }, i) => ({
    id: facilityPointId(f.srvInstId),
    vector: buildQdrantVectors(embeddings[i], `${f.fcltKindNm} - ${f.fcltNm}\n${content}`),
    payload: {
      policyId,
      policyName: `${f.fcltKindNm} - ${f.fcltNm}`,
      category: f.fcltKindNm,
      content,
      status: 'active',
      source: 'welfare_facility',
      srvInstId: f.srvInstId,
      fcltCd: f.fcltCd,
      fcltKindCd: f.fcltKindCd,
      region: f.jrsdSggNm,
      sidoName: f.sidoNm,
      sggCode: f.jrsdSggCd,
      syncHash,
    },
  }));
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await qdrant.upsert(COLLECTION, { wait: true, points });
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      console.warn(`  Qdrant upsert 재시도 (${attempt}/3)...`);
      await sleep(2000 * attempt);
    }
  }
}

// ── Neo4j upsert (레코드별 오류 격리) ────────────────────
async function upsertToNeo4j(facilities: PreparedFacility[]): Promise<void> {
  const session = neo4jDriver.session();
  try {
    for (const { item: f, syncHash } of facilities) {
      const code = f.srvInstId;
      if (!code) continue;
      try {
        await session.run(
          `
          MERGE (fac:WelfareFacility {code: $code})
          SET fac.name = $name, fac.kindCode = $kindCode,
              fac.kindName = $kindName, fac.fcltCd = $fcltCd,
              fac.region = $region, fac.sidoName = $sidoName,
              fac.sggCode = $sggCode,
              fac.source = 'welfare_facility', fac.syncHash = $syncHash,
              fac.updatedAt = datetime()
          `,
          {
            code,
            name: f.fcltNm ?? '',
            kindCode: f.fcltKindCd ?? '',
            kindName: f.fcltKindNm ?? '',
            fcltCd: f.fcltCd ?? '',
            region: f.jrsdSggNm ?? '',
            sidoName: f.sidoNm ?? '',
            sggCode: f.jrsdSggCd ?? '',
            syncHash,
          },
        );
        if (f.fcltKindNm) {
          await session.run(
            `
            MERGE (k:FacilityKind {name: $kind})
            WITH k
            MATCH (fac:WelfareFacility {code: $code})
            MERGE (fac)-[:IS_KIND]->(k)
            `,
            { kind: f.fcltKindNm, code },
          );
        }
      } catch (e) {
        console.warn(`  Neo4j 스킵 [${code}]: ${(e as Error).message}`);
      }
    }
  } finally {
    await session.close();
  }
}

// ── 고아 정리 ─────────────────────────────────────────────
/**
 * 상류 목록에 없는 시설을 지운다.
 *
 * 이번 교체로 식별자가 fcltCd → srvInstId로 바뀌었다. 정리하지 않으면
 * 폐기된 API로 받은 예전 포인트 약 3만 건이 그대로 남아, 이제는 확인할
 * 수 없는 "운영중"과 가짜 신청링크를 근거로 계속 내보낸다.
 *
 * 호출부에서 수집률을 먼저 확인한다 — 부분 수집으로 돌리면 삭제가 된다.
 */
async function sweepQdrantOrphans(livePolicyIds: Set<string>): Promise<number> {
  const stale: Array<string | number> = [];
  let offset: string | number | Record<string, unknown> | undefined;

  do {
    const response = await qdrant.scroll(COLLECTION, {
      limit: 1000,
      offset,
      with_payload: ['policyId'],
      with_vector: false,
      filter: { must: [{ key: 'source', match: { value: 'welfare_facility' } }] },
    });
    for (const point of response.points) {
      const policyId = String(point.payload?.policyId ?? '');
      if (!livePolicyIds.has(policyId)) stale.push(point.id as string | number);
    }
    offset = (response.next_page_offset ?? undefined) as
      | string
      | number
      | Record<string, unknown>
      | undefined;
  } while (offset != null);

  for (let i = 0; i < stale.length; i += 1000) {
    await qdrant.delete(COLLECTION, { wait: true, points: stale.slice(i, i + 1000) });
  }
  return stale.length;
}

async function sweepNeo4jOrphans(liveCodes: Set<string>): Promise<number> {
  const session = neo4jDriver.session();
  try {
    const existing = await session.run(
      `MATCH (fac:WelfareFacility) WHERE fac.source = 'welfare_facility' RETURN fac.code AS code`,
    );
    const stale = existing.records
      .map((record) => String(record.get('code') ?? ''))
      .filter((code) => code && !liveCodes.has(code));

    for (let i = 0; i < stale.length; i += 500) {
      await session.run(
        `
        UNWIND $codes AS code
        MATCH (fac:WelfareFacility {code: code})
        DETACH DELETE fac
        `,
        { codes: stale.slice(i, i + 500) },
      );
    }
    return stale.length;
  } finally {
    await session.close();
  }
}

// ── 메인 ─────────────────────────────────────────────────
async function main() {
  console.log('🏥 사회복지시설 정보 적재 시작');
  await ensureNeo4jConstraints(neo4jDriver);

  // 1. 전체 목록 수집 (목록 + 기본정보 join)
  const { total, items: firstPage } = await fetchFacilityPage(1);
  const totalPages = Math.ceil(total / PAGE_SIZE);
  console.log(`   총 ${total}개 시설, ${totalPages} 페이지`);

  // 페이징 중 상류가 흔들려 같은 시설이 두 페이지에 걸쳐 올 수 있다.
  const bySrvInstId = new Map<string, FacilityItem>();
  for (const item of firstPage) bySrvInstId.set(item.srvInstId, item);

  for (let p = 2; p <= totalPages; p += FETCH_CONCURRENCY) {
    const chunk = Array.from(
      { length: Math.min(FETCH_CONCURRENCY, totalPages - p + 1) },
      (_, i) => p + i,
    );
    const results = await Promise.all(chunk.map(fetchFacilityPage));
    for (const result of results) {
      for (const item of result.items) bySrvInstId.set(item.srvInstId, item);
    }
    process.stdout.write(
      `   수집 중: ${Math.min(p + FETCH_CONCURRENCY - 1, totalPages)}/${totalPages} 페이지\r`,
    );
  }

  const allItems = [...bySrvInstId.values()];
  console.log(`\n✅ 시설 수집 완료: ${allItems.length}개 (상류 신고 ${total}개)`);
  assertCollected('사회복지시설', allItems.length);

  const withAddress = allItems.filter((item) => item.address).length;
  console.log(
    `   주소 보유 ${withAddress}건(${Math.round((withAddress / allItems.length) * 100)}%)`,
  );
  // 전국 균형 확인용. 특정 시도가 0건이면 지역 스코핑이 그 지역에서 빈손이 된다.
  const bySido = new Map<string, number>();
  for (const item of allItems) {
    bySido.set(item.sidoNm || '(미상)', (bySido.get(item.sidoNm || '(미상)') ?? 0) + 1);
  }
  console.log(
    `   시도 ${bySido.size}종 - ` +
      [...bySido.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([name, count]) => `${name} ${count}`)
        .join(', '),
  );

  const prepared = prepareFacilities(allItems);
  const plan = await buildIncrementalSyncPlan({
    client: qdrant,
    collectionName: COLLECTION,
    preparedItems: prepared,
    driver: neo4jDriver,
    graphLabel: 'WelfareFacility',
    graphIdProperty: 'code',
  });
  console.log(
    `   증분 대상 - 벡터 ${plan.vectorUpdates.length}건, 그래프 ${plan.graphUpdates.length}건, 스킵 ${plan.skippedCount}건`,
  );

  if (plan.vectorUpdates.length > 0 || plan.graphUpdates.length > 0) {
    console.log('🔍 임베딩 + 저장 중...');
    const graphUpdateIds = new Set(plan.graphUpdates.map((item) => item.policyId));
    let vectorDone = 0;

    async function processVectorBatch(batch: PreparedFacility[]): Promise<void> {
      const embeddings = await embedTexts(batch.map((item) => item.content));
      const graphBatch = batch.filter((item) => graphUpdateIds.has(item.policyId));
      await Promise.all([
        upsertToQdrant(batch, embeddings),
        graphBatch.length > 0 ? upsertToNeo4j(graphBatch) : Promise.resolve(),
      ]);
      vectorDone += batch.length;
      process.stdout.write(`   벡터 [${vectorDone}/${plan.vectorUpdates.length}] 처리 완료\r`);
    }

    for (let i = 0; i < plan.vectorUpdates.length; i += EMBED_BATCH * EMBED_CONCURRENCY) {
      const concurrentBatches: PreparedFacility[][] = [];
      for (
        let j = i;
        j < Math.min(i + EMBED_BATCH * EMBED_CONCURRENCY, plan.vectorUpdates.length);
        j += EMBED_BATCH
      ) {
        concurrentBatches.push(plan.vectorUpdates.slice(j, j + EMBED_BATCH));
      }
      await Promise.all(concurrentBatches.map(processVectorBatch));
    }

    if (plan.graphOnlyUpdates.length > 0) {
      let graphDone = 0;
      for (let i = 0; i < plan.graphOnlyUpdates.length; i += EMBED_BATCH) {
        const batch = plan.graphOnlyUpdates.slice(i, i + EMBED_BATCH);
        await upsertToNeo4j(batch);
        graphDone += batch.length;
        process.stdout.write(`   그래프 [${graphDone}/${plan.graphOnlyUpdates.length}] 처리 완료\r`);
      }
    }
    console.log();
  } else {
    console.log('   변경된 시설 없음 — 고아 정리만 수행합니다.');
  }

  // 2. 상류에서 사라진 시설 정리. 수집이 온전할 때만 돌린다.
  const coverage = total > 0 ? allItems.length / total : 0;
  if (coverage < SWEEP_MIN_COVERAGE) {
    console.warn(
      `⚠️ 수집률 ${(coverage * 100).toFixed(1)}% — ${SWEEP_MIN_COVERAGE * 100}% 미만이라 고아 정리를 건너뜁니다.`,
    );
  } else {
    const livePolicyIds = new Set(prepared.map((item) => item.policyId));
    const liveCodes = new Set(allItems.map((item) => item.srvInstId));
    const [vectorRemoved, graphRemoved] = await Promise.all([
      sweepQdrantOrphans(livePolicyIds),
      sweepNeo4jOrphans(liveCodes),
    ]);
    console.log(`🧹 고아 정리 - 벡터 ${vectorRemoved}건, 그래프 ${graphRemoved}건 삭제`);
  }

  console.log(`🎉 사회복지시설 증분 동기화 완료!`);
}

// CLI 실행도 동기화 로그를 남긴다 — RAG 캐시 버전이 이 기록에서 나온다.
recordSeedRun('facility', main)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => { await neo4jDriver.close(); });
