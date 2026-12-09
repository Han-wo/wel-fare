/**
 * 한국토지주택공사 분양임대공고문 → Qdrant + Neo4j 적재 시더
 *
 * 왜 필요한가: 마이홈포털 공고(myhome_announcement)는 293건뿐이고 공급기관이
 * LH 276 / 경북개발 11 / 광주도시 4 / 강원개발 2로, 청년 매입임대 공고가
 * 사실상 없었다. "청년 매입임대 신청하고 싶다"는 질문에 줄 공고가 없다는 뜻이다.
 * 이 시더가 LH청약플러스(apply.lh.or.kr) 공고를 직접 가져온다.
 *
 * ⚠️ 공공데이터포털 문서와 실제 API가 다르다 (실측 2026-11-30):
 *   - 날짜 파라미터는 문서의 PAN_NT_ST_DT/CLSG_DT가 아니라 PAN_ST_DT/PAN_ED_DT이고
 *     형식도 YYYY.MM.DD가 아니라 YYYYMMDD다. 문서대로 보내면 날짜가 무시되고
 *     기본 2개월 창으로 떨어져 1,046건 중 181건만 나온다.
 *   - 응답 봉투가 response.body.items가 아니라 [{dsSch:[…]}, {dsList:[…]}] 배열이다.
 *
 * 공고유형(UPP_AIS_TP_CD) 중 복지에 의미 있는 것만 받는다 (2026년 실측):
 *   06 임대주택   1,046건 — 국민임대·영구임대·행복주택·공공임대·통합공공임대
 *   13 주거복지     427건 — 매입임대 197·집주인임대 3  ← 청년 매입임대가 여기 있다
 *   39 신혼희망타운   72건
 * 제외: 01 토지(798), 22 상가(463), 05 분양주택(104) — 복지 질문과 무관하다.
 *
 * 공급정보 API(lhLeaseNoticeSplInfo1/getLeaseNoticeSplInfo1)도 승인돼 있고 호출도
 * 되지만(SS_CODE=Y) 어떤 유형에서도 dsList가 비어 돌아온다(표본 15건 전부).
 * 쓸 데이터가 생기면 여기에 붙인다.
 *
 * 실행: pnpm --filter @welfare-ai/api run db:seed:lh-notice
 */
import axios from 'axios';
import { embedDocuments } from '../../common/embedding';
import { recordSeedRun } from './sync-log.util';
import './http-agent';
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
import { buildCriteriaBlock, buildCriteriaBlockFromLines, pickCriteriaLines } from './lh-notice-detail.util';
import {
  findNoticePdf,
  MAX_PDF_BYTES,
  pdfDownloadUrl,
  pdfToLines,
  reflowPdfLines,
} from './lh-notice-attachment.util';

// ── 설정 ─────────────────────────────────────────────────
const API_KEY = getRequiredAnyEnv(['LH_API_KEY', 'GOV24_API_KEY', 'PUBLIC_DATA_API_KEY']);
const BASE_URL = 'https://apis.data.go.kr/B552555/lhLeaseNoticeInfo1/lhLeaseNoticeInfo1';
const PAGE_SIZE = 100;
const EMBED_BATCH = 100;

/** 복지 질문에 쓰이는 공고유형만. 토지·상가·분양주택은 받지 않는다. */
const NOTICE_TYPES = [
  { code: '06', label: '임대주택' },
  { code: '13', label: '주거복지' },
  { code: '39', label: '신혼희망타운' },
] as const;

/** 과거 공고는 신청할 수 없으니 최근 것만 본다. 환경변수로 늘릴 수 있다. */
const LOOKBACK_MONTHS = Number(process.env.LH_NOTICE_LOOKBACK_MONTHS ?? 18);

/**
 * 접수중 공고만 상세 페이지를 추가로 받아 신청자격을 뽑는다.
 *
 * 왜 접수중만인가: 자격 질문("나 신청 가능해?")은 지금 신청할 수 있는 공고에만
 * 의미가 있다. 전체 2,484건 중 접수중은 93건뿐이라, LH 서버에 보내는 요청이
 * 2,484회에서 93회로 줄고 임베딩 비용도 그만큼만 는다.
 *
 * ⚠️ 공식 API가 아니라 HTML 파싱이다. LH_NOTICE_FETCH_DETAIL=off로 끌 수 있고,
 *    실패해도 공고 적재 자체는 그대로 진행된다(안내문 폴백).
 */
const FETCH_DETAIL = process.env.LH_NOTICE_FETCH_DETAIL !== 'off';
/** LH 서버를 때리지 않도록 동시 요청 수를 낮게 잡는다. */
const DETAIL_CONCURRENCY = Number(process.env.LH_NOTICE_DETAIL_CONCURRENCY ?? 4);
const DETAIL_TIMEOUT_MS = 20000;
// 상세 페이지에서 자격을 뽑은 공고의 최소 비율. 이 밑으로 떨어지면 경보를 띄운다.
// 영구임대·국민임대·행복주택은 자격을 첨부 공고문에만 두므로 '없음'이 섞이는 건
// 정상이다(실측: 92건 중 60건 성공 = 65%). 그래서 0건이 아니라 비율로 본다 —
// 0건만 감시하면 추출이 서서히 비어 가는 걸 놓친다.
const CRITERIA_MIN_RATIO = Number(process.env.LH_CRITERIA_MIN_RATIO ?? 0.3);
/**
 * 상세 페이지에서 자격이 안 나오면 첨부 공고문 PDF를 받아 본다.
 * LH_NOTICE_FETCH_PDF=off로 끌 수 있다 — 느려지거나 LH가 막을 때를 위한 스위치다.
 */
const FETCH_PDF = process.env.LH_NOTICE_FETCH_PDF !== 'off';
const PDF_TIMEOUT_MS = 60000;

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
interface LhNotice {
  panId: string;
  panNm: string;
  /** 공고 세부유형명 — 매입임대 / 국민임대 / 행복주택 등 */
  aisTpCdNm: string;
  /** 상위 유형명 — 임대주택 / 주거복지 */
  uppAisTpNm: string;
  uppAisTpCd: string;
  aisTpCd: string;
  /** 지역명 — '서울특별시', '경기도', '인천광역시 외', '전국' 등 */
  cnpCdNm: string;
  /** 공고상태 — 공고중 / 접수중 / 접수마감 등 */
  panSs: string;
  /** 공고게시일 YYYY.MM.DD */
  panNtStDt: string;
  /** 마감일 YYYY.MM.DD */
  clsgDt: string;
  dtlUrl: string;
  /** 상세 페이지에서 뽑은 신청자격 블록. 못 뽑으면 null. */
  criteria?: string | null;
}

type PreparedNotice = PreparedSyncItem<LhNotice>;

// ── 유틸 ─────────────────────────────────────────────────
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function yyyymmdd(d: Date): string {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

/**
 * 응답에서 dsList를 꺼낸다.
 * 성공이어도 dsList가 아예 없을 수 있다(결과 0건) — 그때는 빈 배열이다.
 */
function readDsList(data: unknown): Record<string, unknown>[] {
  if (!Array.isArray(data)) return [];
  for (const node of data) {
    const list = (node as Record<string, unknown> | null)?.dsList;
    if (Array.isArray(list)) return list as Record<string, unknown>[];
  }
  return [];
}

/** data.go.kr 공통 오류 봉투(초당/일일 제한, 키 미등록 등). */
function readErrorEnvelope(data: unknown): string | null {
  const env = (data as Record<string, unknown> | undefined)?.OpenAPI_ServiceResponse as
    | Record<string, unknown>
    | undefined;
  const header = env?.cmmMsgHeader as Record<string, unknown> | undefined;
  if (!header) return null;
  return String(header.errMsg ?? header.returnAuthMsg ?? 'unknown');
}

const PER_SECOND_LIMIT = /PER_SECOND_EXCEEDS_ERROR|초당 서비스 요청제한/;
const DAILY_LIMIT = /LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR|일일 서비스 요청제한/;

class DailyQuotaExceeded extends Error {
  constructor(msg: string) {
    super(`일일 요청 한도 소진: ${msg}`);
    this.name = 'DailyQuotaExceeded';
  }
}

const RETRY_ATTEMPTS = 4;
const RETRY_BASE_MS = 1000;

async function fetchPage(
  uppAisTpCd: string,
  page: number,
  startDt: string,
  endDt: string,
): Promise<Record<string, unknown>[]> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      const { data } = await axios.get(BASE_URL, {
        params: {
          serviceKey: API_KEY,
          PG_SZ: PAGE_SIZE,
          PAGE: page,
          UPP_AIS_TP_CD: uppAisTpCd,
          // ⚠️ 문서의 PAN_NT_ST_DT/CLSG_DT가 아니다. 위 주석 참고.
          PAN_ST_DT: startDt,
          PAN_ED_DT: endDt,
        },
        timeout: 20000,
        // serviceKey가 이미 URL 인코딩된 값이라 axios가 다시 인코딩하지 않게 한다.
        paramsSerializer: (params: Record<string, unknown>) =>
          Object.entries(params)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join('&'),
      });

      const err = readErrorEnvelope(data);
      if (err) {
        if (DAILY_LIMIT.test(err)) throw new DailyQuotaExceeded(err);
        lastError = new Error(`API 오류: ${err}`);
        if (PER_SECOND_LIMIT.test(err) && attempt < RETRY_ATTEMPTS) {
          await sleep(RETRY_BASE_MS * attempt);
          continue;
        }
        throw lastError;
      }

      return readDsList(data);
    } catch (error) {
      if (error instanceof DailyQuotaExceeded) throw error;
      const payload = (error as { response?: { data?: unknown } })?.response?.data;
      const payloadMsg = readErrorEnvelope(payload) ?? '';
      if (DAILY_LIMIT.test(payloadMsg)) throw new DailyQuotaExceeded(payloadMsg.slice(0, 120));

      lastError = error;
      if (attempt === RETRY_ATTEMPTS) break;
      await sleep(RETRY_BASE_MS * attempt);
    }
  }

  // 조용히 빈 배열을 돌려주지 않는다 — 호출부가 실패를 세어 보고한다.
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function toNotice(raw: Record<string, unknown>): LhNotice {
  const s = (k: string) => String(raw[k] ?? '').trim();
  return {
    panId: s('PAN_ID'),
    panNm: s('PAN_NM'),
    aisTpCdNm: s('AIS_TP_CD_NM'),
    uppAisTpNm: s('UPP_AIS_TP_NM'),
    uppAisTpCd: s('UPP_AIS_TP_CD'),
    aisTpCd: s('AIS_TP_CD'),
    cnpCdNm: s('CNP_CD_NM'),
    panSs: s('PAN_SS'),
    panNtStDt: s('PAN_NT_ST_DT'),
    clsgDt: s('CLSG_DT'),
    // 모바일 URL은 버린다 — 답변에는 PC 링크 하나만 준다.
    dtlUrl: s('DTL_URL'),
  };
}

function buildPageContent(n: LhNotice): string {
  const parts: string[] = [];
  parts.push(`[정책명] ${n.panNm}`);
  parts.push(`[유형] LH ${n.uppAisTpNm} 모집공고`);
  if (n.aisTpCdNm) parts.push(`[공급유형] ${n.aisTpCdNm}`);
  if (n.cnpCdNm) parts.push(`[지역] ${n.cnpCdNm}`);
  parts.push(`[공급기관] 한국토지주택공사(LH)`);
  if (n.panNtStDt) parts.push(`[공고일] ${n.panNtStDt}`);
  if (n.clsgDt) parts.push(`[마감일] ${n.clsgDt}`);
  if (n.panSs) parts.push(`[상태] ${n.panSs}`);
  if (n.dtlUrl) parts.push(`[신청링크] ${n.dtlUrl}`);
  parts.push(`[문의] LH 콜센터 ☎1600-1004`);
  // 이 API는 공고 메타데이터만 준다 — 자격 기준·소득 요건·서류는 공고문
  // 첨부파일(PDF/HWP)에 있고 API로는 못 가져온다. 그 사실을 본문에 적어 두면,
  // 자격 판정 그래프가 "조건이 없다"를 "대조할 수 없음" 표로 늘어놓는 대신
  // 어디를 봐야 하는지 한 줄로 안내할 수 있다.
  if (n.criteria) {
    parts.push(n.criteria);
    parts.push(
      // 출처는 자격 블록 첫 줄이 밝힌다(상세 페이지 / 첨부 공고문 PDF).
      `[참고] 위 자격은 공고에서 추출한 요약입니다. 소득·자산 기준 등 세부 요건은 신청링크의 공고문 원문을 확인하세요.`,
    );
  } else {
    // 상세를 못 받았거나(마감 공고·추출 실패) 자격 문장이 없을 때의 폴백.
    parts.push(
      `[자격 기준] 이 공고 데이터에는 자격 기준·소득 요건·필요 서류가 포함되어 있지 않습니다. 위 신청링크의 공고문 첨부파일에서 확인해야 합니다.`,
    );
  }
  return parts.join('\n');
}

/** Qdrant는 정수 ID를 요구한다. PAN_ID는 16자리라 그대로 못 쓴다. */
function noticePointId(panId: string, uppAisTpCd: string): number {
  const key = `lh_notice_${uppAisTpCd}_${panId}`;
  let hash = 5381;
  for (let i = 0; i < key.length; i++) {
    hash = ((hash << 5) + hash + key.charCodeAt(i)) & 0x7fffffff;
  }
  return (hash + 1_900_000_000) % 2_147_483_647;
}

/**
 * 접수중 공고의 상세 페이지를 받아 신청자격을 채운다.
 *
 * 한 건이 실패해도 전체를 멈추지 않는다 — 자격은 "있으면 좋은" 정보고,
 * 공고 목록 자체는 이미 확보돼 있다. 대신 실패·빈 추출 건수를 돌려줘서
 * 호출부가 반드시 보고하게 한다(조용한 0건이 오늘 세 번 사고를 냈다).
 */
async function fillCriteria(
  notices: LhNotice[],
): Promise<{ filled: number; pdfFilled: number; empty: number; failed: number }> {
  const targets = notices.filter((n) => n.dtlUrl && !/마감/.test(n.panSs));
  if (!FETCH_DETAIL || targets.length === 0) {
    return { filled: 0, pdfFilled: 0, empty: 0, failed: 0 };
  }

  console.log(`\n🔎 접수중 공고 ${targets.length}건의 신청자격 수집 중...`);
  let filled = 0;
  let pdfFilled = 0;
  let empty = 0;
  let failed = 0;

  for (let i = 0; i < targets.length; i += DETAIL_CONCURRENCY) {
    const chunk = targets.slice(i, i + DETAIL_CONCURRENCY);
    await Promise.all(
      chunk.map(async (n) => {
        try {
          const { data } = await axios.get<string>(n.dtlUrl, {
            timeout: DETAIL_TIMEOUT_MS,
            responseType: 'text',
            transformResponse: [(raw: string) => raw],
            headers: {
              // 기본 axios UA로는 막히는 경우가 있다.
              'User-Agent': 'Mozilla/5.0 (compatible; welfare-ai/1.0)',
              'Accept-Language': 'ko-KR,ko;q=0.9',
            },
          });
          const html = String(data);
          const block = buildCriteriaBlock(html);
          if (block) {
            n.criteria = block;
            filled += 1;
            return;
          }

          // HTML에 자격이 없는 유형(영구임대·국민임대·행복주택)은 첨부 공고문에만
          // 싣는다. 실측으로 그 19건 전부 공고문 PDF가 있었다.
          const fromPdf = FETCH_PDF ? await criteriaFromPdf(html) : null;
          if (fromPdf) {
            n.criteria = fromPdf;
            pdfFilled += 1;
          } else {
            n.criteria = null;
            empty += 1;
          }
        } catch {
          n.criteria = null;
          failed += 1;
        }
      }),
    );
    process.stdout.write(`   ${Math.min(i + DETAIL_CONCURRENCY, targets.length)}/${targets.length}\r`);
  }
  console.log('');
  return { filled, pdfFilled, empty, failed };
}

/**
 * 첨부 공고문 PDF에서 자격을 뽑는다. 실패는 null — 호출부가 건수로 보고한다.
 *
 * 디스크에 쓰지 않는다. 내려받는 파일은 신뢰할 수 없는 외부 데이터고, 여기서
 * 필요한 건 텍스트뿐이다.
 */
async function criteriaFromPdf(html: string): Promise<string | null> {
  const attachment = findNoticePdf(html);
  if (!attachment) return null;

  const res = await axios.get<ArrayBuffer>(pdfDownloadUrl(attachment.fileId), {
    timeout: PDF_TIMEOUT_MS,
    responseType: 'arraybuffer',
    maxContentLength: MAX_PDF_BYTES,
    maxBodyLength: MAX_PDF_BYTES,
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; welfare-ai/1.0)' },
  });

  const bytes = new Uint8Array(res.data);
  // 받은 게 PDF가 아니면(로그인 리다이렉트·에러 페이지) 파싱을 시도하지 않는다.
  if (bytes.length < 5 || Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') {
    return null;
  }

  const lines = reflowPdfLines(await pdfToLines(bytes));
  return buildCriteriaBlockFromLines(
    pickCriteriaLines(lines, { maxLine: 400 }),
    '첨부 공고문 PDF',
  );
}

function prepare(notices: LhNotice[]): PreparedNotice[] {
  return notices.map((item) => {
    const policyId = `lh_notice_${item.panId}_${item.uppAisTpCd}`;
    const content = buildPageContent(item);
    return {
      item,
      policyId,
      graphId: policyId,
      content,
      syncHash: makeSyncHash({
        policyId,
        // content를 반드시 넣는다 — 이게 실제로 임베딩되고 저장되는 값이다.
        // 빼면 본문 템플릿을 바꿔도 해시가 그대로라 전부 스킵되고,
        // 인덱스가 조용히 옛 본문인 채로 남는다(실제로 한 번 겪었다).
        content,
        panSs: item.panSs,
        clsgDt: item.clsgDt,
      }),
    };
  });
}

// ── Qdrant ───────────────────────────────────────────────
async function upsertToQdrant(items: PreparedNotice[]): Promise<void> {
  const vectors = await embedDocuments(items.map((i) => i.content));
  const points = items.map((prepared, idx) => {
    const { item: n, policyId, content, syncHash } = prepared;
    return {
      id: noticePointId(n.panId, n.uppAisTpCd),
      vector: buildQdrantVectors(vectors[idx], `${n.panNm}\n${content}`),
      payload: {
        policyId,
        policyName: n.panNm,
        category: '주거',
        ministry: '한국토지주택공사',
        supplyType: n.aisTpCdNm,
        region: n.cnpCdNm,
        annoDate: n.panNtStDt,
        closeDate: n.clsgDt,
        content,
        // 접수마감 공고는 검색에 걸려도 신청할 수 없다. status로 걸러낼 수 있게 둔다.
        status: /마감/.test(n.panSs) ? 'closed' : 'active',
        noticeStatus: n.panSs,
        source: 'lh_notice',
        applyUrl: n.dtlUrl,
        url: n.dtlUrl,
        syncHash,
      },
    };
  });

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await qdrant.upsert(COLLECTION, { wait: true, points });
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      await sleep(2000 * attempt);
    }
  }
}

// ── Neo4j ────────────────────────────────────────────────
async function upsertToNeo4j(items: PreparedNotice[]): Promise<void> {
  const rows = items
    .filter(({ item }) => Boolean(item.panId))
    .map(({ item, policyId, syncHash }) => ({
      id: policyId,
      name: item.panNm,
      supplyType: item.aisTpCdNm,
      region: item.cnpCdNm,
      annoDate: item.panNtStDt,
      closeDate: item.clsgDt,
      noticeStatus: item.panSs,
      syncHash,
    }));
  if (rows.length === 0) return;

  const session = neo4jDriver.session();
  try {
    await session.run(
      `
      UNWIND $rows AS row
      MERGE (ann:HousingAnnouncement {id: row.id})
      SET ann.name = row.name,
          ann.insttNm = '한국토지주택공사',
          ann.suplyTyNm = row.supplyType,
          ann.region = row.region,
          ann.annoDate = row.annoDate,
          ann.closeDate = row.closeDate,
          ann.noticeStatus = row.noticeStatus,
          ann.annoType = 'rental',
          ann.source = 'lh_notice',
          ann.announcementSyncHash = row.syncHash,
          ann.updatedAt = datetime()
      MERGE (inst:Institution {name: '한국토지주택공사'})
      MERGE (ann)-[:SUPPLIED_BY]->(inst)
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
  console.log('🏢 LH 분양임대공고문 적재 시작');
  await ensureNeo4jConstraints(neo4jDriver);

  const end = new Date();
  const start = new Date();
  start.setMonth(start.getMonth() - LOOKBACK_MONTHS);
  const startDt = yyyymmdd(start);
  const endDt = yyyymmdd(end);
  console.log(`   기간: ${startDt} ~ ${endDt} (최근 ${LOOKBACK_MONTHS}개월)`);

  const seen = new Set<string>();
  const notices: LhNotice[] = [];
  const failures: { type: string; page: number; reason: string }[] = [];

  for (const { code, label } of NOTICE_TYPES) {
    let page = 1;
    let got = 0;
    for (;;) {
      let rows: Record<string, unknown>[];
      try {
        rows = await fetchPage(code, page, startDt, endDt);
      } catch (error) {
        if (error instanceof DailyQuotaExceeded) throw error;
        failures.push({
          type: `${code} ${label}`,
          page,
          reason: (error as Error).message.slice(0, 80),
        });
        break;
      }

      for (const raw of rows) {
        const n = toNotice(raw);
        if (!n.panId || !n.panNm) continue;
        // 같은 공고가 여러 유형 코드로 중복될 수 있다.
        const key = `${n.panId}_${n.uppAisTpCd}`;
        if (seen.has(key)) continue;
        seen.add(key);
        notices.push(n);
        got += 1;
      }

      if (rows.length < PAGE_SIZE) break;
      page += 1;
      // 초당 제한을 피하려고 페이지 사이에 잠깐 쉰다.
      await sleep(200);
    }
    console.log(`   ${code} ${label}: ${got}건`);
  }

  console.log(`\n✅ 수집 완료: ${notices.length}건`);

  if (failures.length > 0) {
    console.error(`\n⚠️ ${failures.length}개 페이지 수집 실패`);
    for (const f of failures.slice(0, 10)) {
      console.error(`   - ${f.type} p${f.page}: ${f.reason}`);
    }
  }

  if (notices.length === 0) {
    // 빈 수집을 "변경 없음"으로 넘기지 않는다 — 상류가 깨진 것을 성공으로
    // 보고하면 과거 데이터가 최신인 척 남는다.
    throw new Error('공고를 한 건도 받지 못했습니다 — 상류 API를 확인하세요');
  }

  const capital = notices.filter((n) => /서울|경기|인천/.test(n.cnpCdNm)).length;
  const youth = notices.filter((n) => /청년/.test(n.panNm)).length;
  console.log(`   수도권 ${capital}건 / '청년' 공고 ${youth}건`);

  const detail = await fillCriteria(notices);
  if (FETCH_DETAIL) {
    const succeeded = detail.filled + detail.pdfFilled;
    const attempted = succeeded + detail.empty + detail.failed;
    const ratio = attempted > 0 ? succeeded / attempted : 1;
    console.log(
      `   신청자격 추출: 성공 ${succeeded} (${(ratio * 100).toFixed(0)}%) ` +
        `[상세페이지 ${detail.filled} + 첨부PDF ${detail.pdfFilled}] / ` +
        `어디에도 자격 없음 ${detail.empty} / 요청실패 ${detail.failed}`,
    );
    // 비율이 무너지면 LH가 페이지를 바꿨다는 뜻이다. 조용히 넘기면 자격 답변이
    // 서서히 비어 가는 걸 아무도 모른다.
    if (attempted > 0 && ratio < CRITERIA_MIN_RATIO) {
      console.error(
        `   ⚠️ 신청자격 추출 비율이 ${(ratio * 100).toFixed(0)}%입니다 ` +
          `(경보 기준 ${(CRITERIA_MIN_RATIO * 100).toFixed(0)}%, 실측 기준선 65%) — ` +
          `LH 상세 페이지 구조가 바뀌었을 수 있습니다(lh-notice-detail.util.ts 확인).`,
      );
    }
  }

  const prepared = prepare(notices);
  const plan = await buildIncrementalSyncPlan({
    client: qdrant,
    collectionName: COLLECTION,
    preparedItems: prepared,
    driver: neo4jDriver,
    graphLabel: 'HousingAnnouncement',
    graphIdProperty: 'id',
    graphHashProperty: 'announcementSyncHash',
  });
  console.log(
    `   증분 대상 - 벡터 ${plan.vectorUpdates.length}건, 그래프 ${plan.graphUpdates.length}건, 스킵 ${plan.skippedCount}건`,
  );

  if (plan.vectorUpdates.length === 0 && plan.graphUpdates.length === 0) {
    console.log('✅ 변경 없음');
    return;
  }

  if (plan.vectorUpdates.length > 0) {
    console.log('🔍 임베딩 + 저장 중...');
    for (let i = 0; i < plan.vectorUpdates.length; i += EMBED_BATCH) {
      const batch = plan.vectorUpdates.slice(i, i + EMBED_BATCH);
      await upsertToQdrant(batch);
      const done = Math.min(i + EMBED_BATCH, plan.vectorUpdates.length);
      process.stdout.write(`   벡터 [${done}/${plan.vectorUpdates.length}]\r`);
    }
    console.log('');
  }

  if (plan.graphUpdates.length > 0) {
    console.log('🕸️  Neo4j 저장 중...');
    for (let i = 0; i < plan.graphUpdates.length; i += EMBED_BATCH) {
      await upsertToNeo4j(plan.graphUpdates.slice(i, i + EMBED_BATCH));
    }
  }

  console.log(`\n🎉 LH 공고 증분 적재 완료! (벡터 ${plan.vectorUpdates.length}, 그래프 ${plan.graphUpdates.length})`);
}

recordSeedRun('lh-notice', main)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await neo4jDriver.close();
  });
