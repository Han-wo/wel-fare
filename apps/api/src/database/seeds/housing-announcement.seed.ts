/**
 * 국토교통부_마이홈포털 공공주택 모집공고 → Qdrant + Neo4j 적재 시더
 *  - 공공임대주택 모집공고: /rsdtRcritNtcList
 *  - 공공분양주택 모집공고: /ltRsdtRcritNtcList
 *
 * 실행: ts-node -r dotenv/config --transpile-only src/database/seeds/housing-announcement.seed.ts
 */
import axios from 'axios';
import { embedDocuments } from '../../common/embedding';
import { recordSeedRun } from './sync-log.util';
import './http-agent'; // axios keepAlive 글로벌 적용
import { QdrantClient } from '@qdrant/js-client-rest';
import neo4j from 'neo4j-driver';
import { ensureNeo4jConstraints } from './neo4j-constraints';
import { getRequiredEnv } from '../../common/env.util';
import { effectivePageSize } from './page-size.util';
import {
  buildIncrementalSyncPlan,
  makeSyncHash,
  type PreparedSyncItem,
} from './incremental-sync.util';
import { buildQdrantVectors } from '../../common/sparse-vector';

// ── 설정 ─────────────────────────────────────────────────
const API_KEY = getRequiredEnv('PUBLIC_DATA_API_KEY');
const BASE_URL = 'https://apis.data.go.kr/1613000/HWSPR02';
// 한 요청에 1,000건을 요청한다. 실측: 임대 엔드포인트가 236건을 한 번에 줬으므로
// 이 제공기관(1613000)은 큰 numOfRows를 그대로 적용한다.
const PAGE_SIZE = 1000;
// 공고가 늘어나면 1,000건을 넘는다. 그때 조용히 잘리지 않도록 페이징한다.
// 무한 루프 방지 상한 — 이 값에 닿으면 경고를 띄운다.
const MAX_PAGES = 20;
const EMBED_BATCH = 100;
const COLLECTION = process.env.QDRANT_COLLECTION ?? 'welfare_policies';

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
interface AnnouncementItem {
  pblancId: string;
  houseSn: number;
  sttusNm: string;
  pblancNm: string;
  suplyInsttNm: string;
  houseTyNm: string;
  suplyTyNm: string;
  rcritPblancDe: string;  // YYYYMMDD
  przwnerPresnatnDe: string;
  suplyHoCo: string;
  refrnc: string;
  url: string;
  pcUrl: string;
  type: 'rental' | 'sale';
}

type PreparedAnnouncement = PreparedSyncItem<AnnouncementItem>;

// ── 유틸 ─────────────────────────────────────────────────
function formatDate(d: string): string {
  if (!d || d.length !== 8) return d ?? '';
  return `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6, 8)}`;
}

function buildPageContent(a: AnnouncementItem): string {
  const typeLabel = a.type === 'rental' ? '공공임대주택' : '공공분양주택';
  const parts: string[] = [];
  parts.push(`[정책명] ${typeLabel} 모집공고 - ${a.pblancNm}`);
  parts.push(`[유형] ${typeLabel} 모집공고`);
  if (a.suplyTyNm) parts.push(`[공급유형] ${a.suplyTyNm}`);
  if (a.houseTyNm) parts.push(`[주택유형] ${a.houseTyNm}`);
  parts.push(`[공급기관] ${a.suplyInsttNm}`);
  if (a.suplyHoCo) parts.push(`[공급호수] ${a.suplyHoCo}`);
  if (a.rcritPblancDe) parts.push(`[모집공고일] ${formatDate(a.rcritPblancDe)}`);
  if (a.przwnerPresnatnDe) parts.push(`[당첨자발표일] ${formatDate(a.przwnerPresnatnDe)}`);
  if (a.sttusNm) parts.push(`[상태] ${a.sttusNm}`);
  if (a.refrnc) parts.push(`[문의처] ${a.refrnc}`);
  if (a.url) parts.push(`[공고URL] ${a.url}`);
  return parts.join('\n');
}

function annoPointId(pblancId: string, houseSn: number, type: string): number {
  const key = `anno_${type}_${pblancId}_${houseSn}`;
  let hash = 5381;
  for (let i = 0; i < key.length; i++) {
    hash = ((hash << 5) + hash + key.charCodeAt(i)) & 0x7fffffff;
  }
  return (hash + 1_800_000_000) % 2_147_483_647;
}

// ── API 호출 ─────────────────────────────────────────────
/**
 * 공고 목록을 끝까지 받는다.
 *
 * 왜 페이징하나: 전에는 totalCount를 읽고도 1페이지만 받았다. 지금은 공고가
 * 적어서(임대 236 / 분양 66) 티가 안 나지만, 1,000건을 넘으면 넘는 만큼이
 * 조용히 사라진다. 에러도 로그도 안 남는다 — 오늘 다른 시드에서 세 번 당한
 * 패턴이다. 그래서 받은 수와 totalCount가 다르면 소리 내 알린다.
 */
async function fetchAnnouncements(
  endpoint: string,
  type: 'rental' | 'sale',
): Promise<AnnouncementItem[]> {
  const collected: Record<string, unknown>[] = [];
  let total = 0;
  let size = PAGE_SIZE;

  for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo++) {
    const { data } = await axios.get(`${BASE_URL}/${endpoint}`, {
      params: { serviceKey: API_KEY, numOfRows: size, pageNo },
      timeout: 15000,
    });
    const body = data?.response?.body;
    if (!body) break;

    if (pageNo === 1) {
      total = parseInt(body.totalCount ?? '0', 10);
      if (total === 0) return [];
    }

    const rawItems = body.item;
    const page: Record<string, unknown>[] = Array.isArray(rawItems)
      ? rawItems
      : rawItems
        ? [rawItems]
        : [];
    if (page.length === 0) break;
    collected.push(...page);

    // API가 numOfRows를 깎았으면 받은 만큼이 한 페이지다(page-size.util 참고).
    if (pageNo === 1) size = effectivePageSize({ requested: size, total, received: page.length });
    if (collected.length >= total) break;

    if (pageNo === MAX_PAGES) {
      console.error(
        `   ⚠️ ${endpoint}: 페이지 상한 ${MAX_PAGES}에 도달했습니다 ` +
          `(${collected.length}/${total}건). MAX_PAGES를 올려야 합니다.`,
      );
    }
  }

  // 조용히 덜 받고 끝내지 않는다.
  if (total > 0 && collected.length < total) {
    console.error(
      `   ⚠️ ${endpoint}: ${total}건 중 ${collected.length}건만 받았습니다 — 일부 공고가 빠집니다.`,
    );
  }

  return collected.map((i) => ({
    pblancId: String(i.pblancId ?? ''),
    houseSn: Number(i.houseSn ?? 0),
    sttusNm: String(i.sttusNm ?? ''),
    pblancNm: String(i.pblancNm ?? ''),
    suplyInsttNm: String(i.suplyInsttNm ?? ''),
    houseTyNm: String(i.houseTyNm ?? ''),
    suplyTyNm: String(i.suplyTyNm ?? ''),
    rcritPblancDe: String(i.rcritPblancDe ?? ''),
    przwnerPresnatnDe: String(i.przwnerPresnatnDe ?? ''),
    suplyHoCo: String(i.suplyHoCo ?? ''),
    refrnc: String(i.refrnc ?? ''),
    url: String(i.url ?? ''),
    pcUrl: String(i.pcUrl ?? ''),
    type,
  }));
}

// ── 임베딩 ─────────────────────────────────────────────
async function embedTexts(texts: string[]): Promise<number[][]> {
  // 공급자·차원·배치는 common/embedding.ts가 단독으로 정한다.
  return embedDocuments(texts);
}

function prepareAnnouncements(items: AnnouncementItem[]): PreparedAnnouncement[] {
  return items.map((item) => {
    const policyId = `anno_${item.type}_${item.pblancId}_${item.houseSn}`;
    const content = buildPageContent(item);
    return {
      item,
      policyId,
      graphId: policyId,
      content,
      syncHash: makeSyncHash({
        policyId,
        content,
        status: item.sttusNm,
        supplyType: item.suplyTyNm,
        houseType: item.houseTyNm,
        winnerDate: item.przwnerPresnatnDe,
        supplyCount: item.suplyHoCo,
        url: item.url,
      }),
    };
  });
}

// ── Qdrant upsert (retry) ─────────────────────────────────
async function upsertToQdrant(items: PreparedAnnouncement[], embeddings: number[][]): Promise<void> {
  const points = items.map(({ item: a, policyId, content, syncHash }, i) => ({
    id: annoPointId(a.pblancId, a.houseSn, a.type),
    vector: buildQdrantVectors(embeddings[i], `${a.pblancNm}\n${content}`),
    payload: {
      policyId,
      policyName: a.pblancNm,
      category: a.type === 'rental' ? '공공임대주택 모집공고' : '공공분양주택 모집공고',
      ministry: a.suplyInsttNm,
      supplyType: a.suplyTyNm,
      houseType: a.houseTyNm,
      annoDate: a.rcritPblancDe,
      winnerDate: a.przwnerPresnatnDe,
      supplyCount: a.suplyHoCo,
      content,
      status: 'active',
      source: 'myhome_announcement',
      url: a.url,
      syncHash,
    },
  }));
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await qdrant.upsert(COLLECTION, { wait: true, points });
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
}

// ── Neo4j upsert (배치 UNWIND) ────────────────────────────
async function upsertToNeo4j(items: PreparedAnnouncement[]): Promise<void> {
  const rows = items
    .filter(({ item: a }) => Boolean(a.pblancId))
    .map(({ item: a, policyId: id, syncHash }) => {
      const insttNm = a.suplyInsttNm ?? '';
      return {
        id,
        name: a.pblancNm ?? '',
        insttNm,
        suplyTyNm: a.suplyTyNm ?? '',
        houseTyNm: a.houseTyNm ?? '',
        annoDate: a.rcritPblancDe ?? '',
        annoType: a.type === 'rental' ? 'rental' : 'sale',
        syncHash,
        institutions: insttNm ? [insttNm] : [],
      };
    });
  if (rows.length === 0) return;

  const session = neo4jDriver.session();
  try {
    await session.run(
      `
      UNWIND $rows AS row
      MERGE (ann:HousingAnnouncement {id: row.id})
      SET ann.name = row.name,
          ann.insttNm = row.insttNm,
          ann.suplyTyNm = row.suplyTyNm,
          ann.houseTyNm = row.houseTyNm,
          ann.annoDate = row.annoDate,
          ann.annoType = row.annoType,
          ann.source = 'myhome_announcement',
          ann.announcementSyncHash = row.syncHash,
          ann.updatedAt = datetime()
      WITH ann, row
      FOREACH (instName IN row.institutions |
        MERGE (inst:Institution {name: instName})
        MERGE (ann)-[:SUPPLIED_BY]->(inst)
      )
      `,
      { rows },
    );
  } catch (e) {
    console.warn(`  Neo4j 배치 실패 (${rows.length}건): ${(e as Error).message}`);
  } finally {
    await session.close();
  }
}

// ── 메인 ─────────────────────────────────────────────────
async function main() {
  console.log('📢 공공주택 모집공고 적재 시작');
  await ensureNeo4jConstraints(neo4jDriver);

  const [rentalItems, saleItems] = await Promise.all([
    fetchAnnouncements('rsdtRcritNtcList', 'rental'),
    fetchAnnouncements('ltRsdtRcritNtcList', 'sale'),
  ]);
  console.log(`   임대 모집공고: ${rentalItems.length}건, 분양 모집공고: ${saleItems.length}건`);

  const allItems = [...rentalItems, ...saleItems];
  console.log(`   총 ${allItems.length}건`);

  // 0건은 "변경 없음"이 아니라 수집 실패다. 조용히 넘기면 공고가 통째로
  // 사라진 걸 아무도 모른다 — 시설 시드가 이 패턴으로 몇 달간 깨져 있었고
  // 임대주택·복지로 시드도 같은 이유로 데이터를 잃었다.
  if (allItems.length === 0) {
    throw new Error(
      '모집공고를 한 건도 받지 못했습니다 — ' +
        'API 키 일일 한도, 응답 구조 변경, 서비스 장애 중 하나입니다.',
    );
  }

  const prepared = prepareAnnouncements(allItems);
  const plan = await buildIncrementalSyncPlan({
    client: qdrant,
    collectionName: COLLECTION,
    preparedItems: prepared,
    driver: neo4jDriver,
    graphLabel: 'HousingAnnouncement',
    graphHashProperty: 'announcementSyncHash',
  });
  console.log(
    `   증분 대상 - 벡터 ${plan.vectorUpdates.length}건, 그래프 ${plan.graphUpdates.length}건, 스킵 ${plan.skippedCount}건`,
  );

  if (plan.vectorUpdates.length === 0 && plan.graphUpdates.length === 0) {
    console.log('✅ 변경 없음');
    return;
  }

  console.log('🔍 임베딩 + 저장 중...');
  const graphUpdateIds = new Set(plan.graphUpdates.map((item) => item.policyId));
  let vectorDone = 0;
  for (let i = 0; i < plan.vectorUpdates.length; i += EMBED_BATCH) {
    const batch = plan.vectorUpdates.slice(i, i + EMBED_BATCH);
    const embeddings = await embedTexts(batch.map((item) => item.content));
    const graphBatch = batch.filter((item) => graphUpdateIds.has(item.policyId));
    await Promise.all([
      upsertToQdrant(batch, embeddings),
      graphBatch.length > 0 ? upsertToNeo4j(graphBatch) : Promise.resolve(),
    ]);
    vectorDone += batch.length;
    process.stdout.write(`   벡터 [${vectorDone}/${plan.vectorUpdates.length}] 처리 완료\r`);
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

  console.log(`\n🎉 공공주택 모집공고 증분 동기화 완료!`);
}

// CLI 실행도 동기화 로그를 남긴다 — RAG 캐시 버전이 이 기록에서 나온다.
recordSeedRun('housing-announcement', main)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => { await neo4jDriver.close(); });
