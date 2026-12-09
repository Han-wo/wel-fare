/**
 * 지자체 복지서비스 공공API → Qdrant + Neo4j 적재 시더
 *
 * 실행: ts-node --transpile-only src/database/seeds/local-welfare.seed.ts
 */
import axios from 'axios';
import { embedDocuments } from '../../common/embedding';
import { expandToChunkPoints, type ChunkPoint } from './chunk-points.util';
import {
  DetailBudget,
  isRateLimited,
  loadStoredRawData,
  pickStoredDetail,
} from './detail-cache.util';
import { recordSeedRun } from './sync-log.util';
import { assertCollected } from './seed-guard.util';
import * as http from 'node:http';
import * as https from 'node:https';
import * as xml2js from 'xml2js';
import { QdrantClient } from '@qdrant/js-client-rest';
import neo4j from 'neo4j-driver';
import { getRequiredAnyEnv, getRequiredEnv } from '../../common/env.util';
import {
  buildIncrementalSyncPlan,
  makeSyncHash,
  type PreparedSyncItem,
} from './incremental-sync.util';
import { buildQdrantVectors } from '../../common/sparse-vector';
import { canonicalSidoCode, getSidoCode, getSidoName } from '@welfare-ai/shared-utils';
import {
  closePolicySyncDataSource,
  syncPoliciesToPostgres,
  type RelationalPolicyUpsertInput,
} from './policy-relational-sync.util';
import { ensureNeo4jConstraints } from './neo4j-constraints';

// ── 설정 ─────────────────────────────────────────────────
const API_KEY = getRequiredAnyEnv([
  'BOKJIRO_API_KEY',
  'PUBLIC_DATA_API_KEY',
]);
const LOCAL_BASE_URL =
  'https://apis.data.go.kr/B554287/LocalGovernmentWelfareInformations';
const PAGE_SIZE = 100;
const EMBED_BATCH = 100;
const COLLECTION = process.env.QDRANT_COLLECTION ?? 'welfare_policies';
const publicApiClient = axios.create({
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 16 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 16 }),
});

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
interface LocalPolicyListItem {
  servId: string;
  servNm: string;
  ctpvNm: string;    // 시도명
  sggNm?: string;    // 시군구명
  bizChrDeptNm?: string; // 담당부서
  servDgst: string;
  lifeNmArray?: string;
  intrsThemaNmArray?: string;
  aplyMtdNm?: string;
  sprtCycNm?: string;
  srvPvsnNm?: string;
  lastModYmd?: string;
}

interface LocalPolicyDetail extends LocalPolicyListItem {
  sprtTrgtCn?: string;  // 지원대상
  slctCritCn?: string;  // 선정기준
  alwServCn?: string;   // 지원서비스 내용
  aplyMtdCn?: string;   // 신청방법
  enfcBgngYmd?: string; // 시행일
  enfcEndYmd?: string;  // 종료일
}

type PreparedLocalPolicy = PreparedSyncItem<LocalPolicyDetail>;

// ── 유틸 ─────────────────────────────────────────────────
function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableRequestError(error: unknown) {
  if (!axios.isAxiosError(error)) return false;
  const status = error.response?.status ?? 0;
  return (
    status === 429 ||
    status >= 500 ||
    !error.response ||
    ['ECONNABORTED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error.code ?? '')
  );
}

async function withRetry<T>(task: () => Promise<T>, attempts = 4, baseDelayMs = 750): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      if (!isRetryableRequestError(error) || attempt === attempts - 1) {
        throw error;
      }
      await sleep(baseDelayMs * (attempt + 1));
    }
  }

  throw lastError;
}

function cleanText(text?: string): string {
  if (!text) return '';
  return text.replace(/\s+/g, ' ').replace(/\n+/g, '\n').trim();
}

function splitValues(value?: string) {
  return value?.split(',').map((item) => item.trim()).filter(Boolean) ?? [];
}

function normalizeDate(value?: string) {
  if (!value || !/^\d{8}$/.test(value)) return null;
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

function buildPageContent(p: LocalPolicyDetail): string {
  const parts: string[] = [];
  parts.push(`[정책명] ${p.servNm}`);
  parts.push(`[지역] ${p.ctpvNm}${p.sggNm && p.sggNm !== p.ctpvNm ? ' ' + p.sggNm : ''}`);
  if (p.bizChrDeptNm) parts.push(`[담당부서] ${p.bizChrDeptNm}`);
  if (p.servDgst) parts.push(`[개요] ${cleanText(p.servDgst)}`);
  if (p.lifeNmArray) parts.push(`[생애주기] ${p.lifeNmArray}`);
  if (p.intrsThemaNmArray) parts.push(`[주제] ${p.intrsThemaNmArray}`);
  if (p.sprtTrgtCn) parts.push(`[지원대상]\n${cleanText(p.sprtTrgtCn)}`);
  if (p.slctCritCn) parts.push(`[선정기준]\n${cleanText(p.slctCritCn)}`);
  if (p.alwServCn) parts.push(`[지원내용]\n${cleanText(p.alwServCn)}`);
  if (p.aplyMtdCn) parts.push(`[신청방법]\n${cleanText(p.aplyMtdCn)}`);
  if (p.sprtCycNm) parts.push(`[지원주기] ${p.sprtCycNm}`);
  if (p.srvPvsnNm) parts.push(`[제공유형] ${p.srvPvsnNm}`);
  if (p.aplyMtdNm) parts.push(`[신청방법] ${p.aplyMtdNm}`);
  parts.push(`[신청링크] https://www.bokjiro.go.kr/ssis-tbu/twataa/wlfareInfo/moveTWAT52011M.do?wlfareInfoId=${p.servId}`);
  return parts.join('\n');
}

// ── servId → 숫자 ID (Qdrant point id) ───────────────────
function servIdToNum(servId: string): number {
  let hash = 5381;
  for (let i = 0; i < servId.length; i++) {
    hash = ((hash << 5) + hash + servId.charCodeAt(i)) & 0x7fffffff;
  }
  // 중앙부처(welfare-api.seed)와 충돌 방지: offset 추가
  return (hash + 1_000_000_000) % 2_147_483_647;
}

// ── API 호출 ─────────────────────────────────────────────
async function parseXml(xml: string): Promise<Record<string, unknown>> {
  return xml2js.parseStringPromise(xml, { explicitArray: false, trim: true });
}

async function fetchList(pageNo: number): Promise<{ total: number; items: LocalPolicyListItem[] }> {
  const { data } = await withRetry(() =>
    publicApiClient.get(`${LOCAL_BASE_URL}/LcgvWelfarelist`, {
      params: { serviceKey: API_KEY, numOfRows: PAGE_SIZE, pageNo },
      responseType: 'text',
      timeout: 15000,
    }),
  );

  // 목록 API는 XML 반환(상세와 동일). _type=json을 붙여도 XML이 오므로
  // JSON.parse를 쓰면 "Unexpected token '<'"로 전체 시드가 죽는다.
  const parsed = await parseXml(data);
  const root = parsed.wantedList as Record<string, unknown>;
  const total = parseInt(root.totalCount as string, 10);
  const rawItems = root.servList as Record<string, string>[] | undefined;
  if (!rawItems) return { total, items: [] };
  const arr = Array.isArray(rawItems) ? rawItems : [rawItems];
  return {
    total,
    items: arr.map((i) => ({
      servId: i.servId,
      servNm: i.servNm,
      ctpvNm: i.ctpvNm,
      sggNm: i.sggNm,
      bizChrDeptNm: i.bizChrDeptNm,
      servDgst: i.servDgst,
      lifeNmArray: i.lifeNmArray,
      intrsThemaNmArray: i.intrsThemaNmArray,
      aplyMtdNm: i.aplyMtdNm,
      sprtCycNm: i.sprtCycNm,
      srvPvsnNm: i.srvPvsnNm,
      lastModYmd: i.lastModYmd,
    })),
  };
}

const DETAIL_FIELDS = [
  'sprtTrgtCn',
  'slctCritCn',
  'alwServCn',
  'aplyMtdCn',
  'enfcBgngYmd',
  'enfcEndYmd',
] as const;

/**
 * 상세 조회. 저장된 rawData에 상세가 있으면 네트워크를 타지 않는다.
 *
 * 목록이 4,818건이라 전건 조회는 복지로 일일 한도(1,000건)를 크게 넘는다.
 * 예전에는 429를 catch로 삼켜 상세가 빈 채로 덮어써졌고, syncHash가
 * content에서 나오므로 멀쩡한 레코드가 더 나쁜 내용으로 재적재됐다.
 * 조회 실패 시 기존 값을 그대로 돌려주는 것이 핵심이다.
 */
async function fetchDetail(
  servId: string,
  stored: Map<string, Record<string, unknown>>,
  budget: DetailBudget,
): Promise<Partial<LocalPolicyDetail>> {
  const cached = pickStoredDetail(stored.get(`local_bokjiro:${servId}`), DETAIL_FIELDS);
  if (cached) {
    budget.countReused();
    return cached as Partial<LocalPolicyDetail>;
  }
  if (budget.isExhausted) {
    budget.countFailed();
    return {};
  }

  try {
    const { data } = await withRetry(() =>
      publicApiClient.get(`${LOCAL_BASE_URL}/LcgvWelfaredetailed`, {
        params: { serviceKey: API_KEY, servId },
        timeout: 10000,
      }),
    );
    const parsed = await parseXml(data);
    const d = (parsed.wantedDtl ?? {}) as Record<string, string>;
    if (!parsed.wantedDtl && typeof data === 'string' && data.includes('LIMITED_NUMBER')) {
      budget.markExhausted();
      budget.countFailed();
      return {};
    }
    budget.countFetched();
    return {
      sprtTrgtCn: d.sprtTrgtCn,
      slctCritCn: d.slctCritCn,
      alwServCn: d.alwServCn,
      aplyMtdCn: d.aplyMtdCn,
      enfcBgngYmd: d.enfcBgngYmd,
      enfcEndYmd: d.enfcEndYmd,
    };
  } catch (error) {
    if (isRateLimited(error)) budget.markExhausted();
    budget.countFailed();
    return {};
  }
}

// ── 임베딩 ─────────────────────────────────────────────
async function embedTexts(texts: string[]): Promise<number[][]> {
  // 공급자·차원·배치는 common/embedding.ts가 단독으로 정한다.
  return embedDocuments(texts);
}

function preparePolicies(policies: LocalPolicyDetail[]): PreparedLocalPolicy[] {
  return policies.map((policy) => {
    const policyId = policy.servId;
    const content = buildPageContent(policy);
    return {
      item: policy,
      policyId,
      graphId: policyId,
      content,
      syncHash: makeSyncHash({
        policyId,
        content,
        region: policy.ctpvNm,
        sigungu: policy.sggNm,
        ministry: policy.bizChrDeptNm,
        sourceUpdatedAt: policy.lastModYmd ?? '',
      }),
    };
  });
}

function toRelationalPolicyInput(policy: LocalPolicyDetail): RelationalPolicyUpsertInput {
  const tags = [...splitValues(policy.lifeNmArray), ...splitValues(policy.intrsThemaNmArray)];
  const requirements = [
    policy.sprtTrgtCn
      ? {
          reqType: 'TARGET_DETAIL',
          description: cleanText(policy.sprtTrgtCn),
        }
      : null,
    policy.slctCritCn
      ? {
          reqType: 'SELECTION_CRITERIA',
          description: cleanText(policy.slctCritCn),
        }
      : null,
  ].filter(Boolean) as RelationalPolicyUpsertInput['requirements'];

  return {
    externalId: `local_bokjiro:${policy.servId}`,
    source: 'local_bokjiro',
    name: policy.servNm,
    category: splitValues(policy.intrsThemaNmArray)[0] ?? '지자체 복지서비스',
    subcategory: splitValues(policy.intrsThemaNmArray).slice(1).join(' · ') || null,
    provider: policy.bizChrDeptNm ?? null,
    summary: cleanText(policy.servDgst),
    content: buildPageContent(policy),
    targetSummary: cleanText(policy.sprtTrgtCn),
    benefitType: policy.srvPvsnNm ?? null,
    applicationStart: normalizeDate(policy.enfcBgngYmd),
    applicationEnd: normalizeDate(policy.enfcEndYmd),
    status: 'ACTIVE',
    applyUrl: `https://www.bokjiro.go.kr/ssis-tbu/twataa/wlfareInfo/moveTWAT52011M.do?wlfareInfoId=${policy.servId}`,
    // 대표 코드로 저장한다 — 구 코드(42/45)가 더 퍼지면 지역 비교가 또 갈린다.
    sidoCodes: [canonicalSidoCode(getSidoCode(policy.ctpvNm) ?? '') || null].filter(
      Boolean,
    ) as string[],
    tags,
    rawData: policy as unknown as Record<string, unknown>,
    qdrantPointId: String(servIdToNum(policy.servId)),
    neo4jNodeId: policy.servId,
    requirements,
  };
}

// ── Qdrant upsert ────────────────────────────────────────
async function upsertToQdrant(
  policies: ChunkPoint<LocalPolicyDetail>[],
  embeddings: number[][],
): Promise<void> {
  const points = policies.map(
    ({ item: p, policyId, content, syncHash, chunkIndex, chunkTotal, pointId }, i) => ({
    id: pointId,
    vector: buildQdrantVectors(embeddings[i], `${p.servNm}\n${content}`),
    payload: {
      policyId,
      chunkIndex,
      chunkTotal,
      policyName: p.servNm,
      category: p.intrsThemaNmArray ?? '',
      region: p.ctpvNm,
      sigungu: p.sggNm ?? '',
      ministry: p.bizChrDeptNm ?? '',
      lifeStage: p.lifeNmArray ?? '',
      onlineApply: (p.aplyMtdNm ?? '').includes('인터넷') || (p.aplyMtdNm ?? '').includes('모바일'),
      supportCycle: p.sprtCycNm ?? '',
      provisionType: p.srvPvsnNm ?? '',
      content,
      applyUrl: `https://www.bokjiro.go.kr/ssis-tbu/twataa/wlfareInfo/moveTWAT52011M.do?wlfareInfoId=${p.servId}`,
      status: 'active',
      source: 'local_bokjiro',
      syncHash,
    },
  }));
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await qdrant.upsert(COLLECTION, { wait: true, points });
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      await sleep(1000 * (attempt + 1));
    }
  }
}

// ── Neo4j upsert ─────────────────────────────────────────
async function upsertToNeo4j(policies: PreparedLocalPolicy[]): Promise<void> {
  if (policies.length === 0) return;
  const rows = policies.map(({ item: p, syncHash }) => ({
    id: p.servId,
    name: p.servNm,
    region: p.ctpvNm ?? '',
    // Region 노드는 code로 MERGE하고 표시명은 현행 명칭으로 맞춘다. 상류가 개편 전
    // 명칭('강원도')을 줘도 노드가 쪼개지지 않게 대표 코드로 수렴시킨다.
    regionCode: canonicalSidoCode(getSidoCode(p.ctpvNm ?? '') ?? ''),
    regionName: getSidoName(canonicalSidoCode(getSidoCode(p.ctpvNm ?? '') ?? '')),
    sigungu: p.sggNm ?? '',
    ministry: p.bizChrDeptNm ?? '',
    summary: cleanText(p.servDgst),
    supportCycle: p.sprtCycNm ?? '',
    provisionType: p.srvPvsnNm ?? '',
    syncHash,
    lifeStages: splitValues(p.lifeNmArray),
    themes: splitValues(p.intrsThemaNmArray),
  }));

  const session = neo4jDriver.session();
  try {
    await session.run(
      `
      UNWIND $rows AS row
      MERGE (pol:Policy {id: row.id})
      SET pol.name = row.name,
          pol.region = row.region,
          pol.sigungu = row.sigungu,
          pol.ministry = row.ministry,
          pol.summary = row.summary,
          pol.supportCycle = row.supportCycle,
          pol.provisionType = row.provisionType,
          pol.source = 'local_bokjiro',
          pol.syncHash = row.syncHash,
          pol.updatedAt = datetime()
      WITH pol, row
      FOREACH (code IN CASE WHEN row.regionCode <> '' THEN [row.regionCode] ELSE [] END |
        MERGE (r:Region {code: code})
          SET r.name = row.regionName
        MERGE (pol)-[:AVAILABLE_IN]->(r)
      )
      FOREACH (stage IN row.lifeStages |
        MERGE (ls:LifeStage {name: stage})
        MERGE (pol)-[:TARGETS_LIFE_STAGE]->(ls)
      )
      FOREACH (theme IN row.themes |
        MERGE (th:Theme {name: theme})
        MERGE (pol)-[:HAS_THEME]->(th)
      )
      `,
      { rows },
    );
  } finally {
    await session.close();
  }
}

// ── 메인 ─────────────────────────────────────────────────
async function main() {
  console.log('🚀 지자체 복지서비스 공공API 데이터 적재 시작');
  await ensureNeo4jConstraints(neo4jDriver);

  console.log('📋 정책 목록 수집 중...');
  const allItems: LocalPolicyListItem[] = [];
  const { total, items: firstPage } = await fetchList(1);
  allItems.push(...firstPage);
  const totalPages = Math.ceil(total / PAGE_SIZE);
  console.log(`   총 ${total}개 지자체 정책, ${totalPages} 페이지`);

  for (let page = 2; page <= totalPages; page++) {
    const { items } = await fetchList(page);
    allItems.push(...items);
    process.stdout.write(`   페이지 ${page}/${totalPages}\r`);
    await sleep(120);
  }
  console.log(`\n✅ 목록 수집 완료: ${allItems.length}개`);
  assertCollected('지자체 복지서비스 목록', allItems.length);

  // 이미 상세를 확보한 항목은 네트워크를 타지 않는다(일일 한도 보호).
  const storedRawData = await loadStoredRawData('local_bokjiro');
  const detailBudget = new DetailBudget();
  console.log(`🔍 상세 조회 + 임베딩 + 저장 중... (저장본 ${storedRawData.size}건 보유)`);
  let vectorUpdated = 0;
  let graphUpdated = 0;
  let skipped = 0;
  for (let i = 0; i < allItems.length; i += EMBED_BATCH) {
    const batch = allItems.slice(i, i + EMBED_BATCH);

    const details = await Promise.all(
      batch.map(async (item) => {
        const detail = await fetchDetail(item.servId, storedRawData, detailBudget);
        return { ...item, ...detail } as LocalPolicyDetail;
      }),
    );

    const prepared = preparePolicies(details);
    const plan = await buildIncrementalSyncPlan({
      client: qdrant,
      collectionName: COLLECTION,
      preparedItems: prepared,
      // 배치 루프 — 전체 0건은 위 assertCollected가 이미 막았다
      allowEmpty: true,
      driver: neo4jDriver,
      graphLabel: 'Policy',
    });
    skipped += plan.skippedCount;
    const touchedPolicyIds = new Set([
      ...plan.vectorUpdates.map((item) => item.policyId),
      ...plan.graphUpdates.map((item) => item.policyId),
    ]);
    const relationalBatch = details
      .filter((item) => touchedPolicyIds.has(item.servId))
      .map((item) => toRelationalPolicyInput(item));

    const vectorPromise =
      plan.vectorUpdates.length > 0
        ? (async () => {
            // 긴 문서는 섹션 경계로 조각내 각각 임베딩한다(97%는 조각 1개라 무변경).
            const chunkPoints = expandToChunkPoints(
              plan.vectorUpdates,
              (item) => servIdToNum((item.item as LocalPolicyDetail).servId),
              'local_bokjiro',
            );
            const embeddings = await embedTexts(chunkPoints.map((c) => c.content));
            await upsertToQdrant(chunkPoints, embeddings);
            vectorUpdated += plan.vectorUpdates.length;
          })()
        : Promise.resolve();

    const graphPromise =
      plan.graphUpdates.length > 0
        ? (async () => {
            await upsertToNeo4j(plan.graphUpdates);
            graphUpdated += plan.graphUpdates.length;
          })()
        : Promise.resolve();

    await Promise.all([
      vectorPromise,
      graphPromise,
      syncPoliciesToPostgres(relationalBatch),
    ]);

    const done = Math.min(i + EMBED_BATCH, allItems.length);
    process.stdout.write(`   [${done}/${allItems.length}] 처리 완료\r`);
  }

  console.log(
    `\n🎉 지자체 복지 정책 증분 적재 완료! (벡터 ${vectorUpdated}, 그래프 ${graphUpdated}, 스킵 ${skipped})`,
  );
}

// CLI 실행도 동기화 로그를 남긴다 — RAG 캐시 버전이 이 기록에서 나온다.
recordSeedRun('local-welfare', main)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePolicySyncDataSource();
    await neo4jDriver.close();
  });
