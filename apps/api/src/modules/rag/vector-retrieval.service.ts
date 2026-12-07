import { Injectable, Logger } from '@nestjs/common';
import { FACILITY_COLLECTION } from '../../common/qdrant-collections';
import { ConfigService } from '@nestjs/config';
import { embedQuery, embeddingModelName } from '../../common/embedding';
import { QdrantClient } from '@qdrant/js-client-rest';
import { TraceFacade } from './trace-facade.service';
import type {
  EligibilityRetrievalResult,
  RetrievalResult,
} from './retrieval.types';
import {
  buildProfileCacheFingerprint,
  dedupeItems,
  extractPolicyIdFromPayload,
  extractTraceLabel,
  formatEligibilityProfile,
  mapTraceKind,
  normalizeCacheText,
  toRetrievalItem,
} from './retrieval-helpers';
import type { UserProfile as UserProfileType } from '@welfare-ai/shared-types';
import { SIDO_CODES } from '@welfare-ai/shared-utils';
import { RagCacheService } from './rag-cache.service';
import { RerankerService } from './reranker.service';
import {
  encodeSparseVector,
  SPARSE_VECTOR_NAME,
} from '../../common/sparse-vector';

const EMBEDDING_CACHE_TTL_SECONDS = 60 * 60 * 24;
const RETRIEVAL_CACHE_TTL_SECONDS = 60 * 10;
const FAST_MOVING_CACHE_TTL_SECONDS = 60 * 5;

// 리랭킹이 실패했을 때 점수가 누락된 문서에 주는 중립 점수. 융합(RRF) 점수는
// 랭크 기반(0.5~1.0)이라 리랭크 점수(관련성 0~1)와 섞으면 누락 문서가 부당하게
// 상위로 올라가므로, "주제는 겹치나 확신 없음" 대역의 상수로 고정한다.
const RERANK_MISSING_SCORE = 0.25;

// 일반 복지 검색: 프로필 온톨로지를 하드 필터(must)로 쓰면 프로필과 안 맞는
// 특정 정책(예: 36세 유저의 "기초연금")이 코퍼스에 있어도 후보군에서 원천 배제된다.
// 그래서 (1) source 전체 의미검색으로 recall을 확보하고, (2) 온톨로지 후보는
// 같은 쿼리 벡터로 랭킹해 부스트로 합친다(union + boost). 최종 적합 판단은 LLM이
// 프로필 컨텍스트로 수행한다.
const GENERAL_WELFARE_SEMANTIC_LIMIT = 10;
const GENERAL_WELFARE_ONTOLOGY_LIMIT = 8;
const GENERAL_WELFARE_RESULT_LIMIT = 8;
const GENERAL_WELFARE_SEMANTIC_THRESHOLD = 0.4;
const GENERAL_WELFARE_ONTOLOGY_BOOST = 0.15;

// 추천 질문용 후보 풀. 분류당 상한을 두고 걸러내므로 최종 필요 수(4)보다
// 넉넉히 뽑아야 상한에 막혀 후보가 고갈되지 않는다.
const SUGGESTION_CANDIDATE_LIMIT = 24;
const SUGGESTION_PER_CATEGORY_CAP = 1;

// 추천 질문은 "제도 카탈로그"에서만 뽑는다. lh_housing·applyhome은 개별 임대단지·
// 모집공고 목록이라 코퍼스의 대부분(7만여 건)을 차지하는데, 프로필 텍스트에 들어가는
// "무주택" 신호와 맞물려 후보 상위를 전부 잠식한다("국민임대 - 남구"가 6번 반복되는
// 식). 제도 소스로 좁혀야 분야 상한(위)이 비로소 의미를 갖는다.
const SUGGESTION_SOURCES = [
  'bokjiro',
  'local_bokjiro',
  'gov24',
  'static_doc',
  'youth_center',
] as const;

type QdrantHit = {
  id?: string | number;
  score?: number | null;
  payload?: Record<string, unknown> | null;
};

type QdrantFilter = NonNullable<
  NonNullable<Parameters<QdrantClient['search']>[1]>['filter']
>;

/**
 * 프로필의 sidoCode(2자리 법정동 시도코드)를 사회복지시설 데이터의 시도명으로
 * 바꾼다. 코드로 직접 맞추지 않는 이유가 있다.
 *
 * 시설 API(B554287)의 jrsdSggCd는 개편된 법정동코드를 쓴다 — 실측에서
 * 강원 51, 전북 52, 그리고 광주·전남이 합쳐진 "전남광주통합특별시" 12가
 * 나왔고, 구 코드 29/42/45/46은 한 건도 없었다. 반면 앱의 SIDO_CODES와
 * 프로필 드롭다운, 청약 공고의 Region.code는 아직 구 코드다(청약 공고
 * 실측: 11~50만 존재, 12/51/52는 0건). 코드로 join하면 그 네 지역
 * 사용자에게 시설이 0건이 된다.
 *
 * 그래서 이름으로 맞추고, 개편 전후 이름을 같이 넣는다. 지역 필터가 0건이면
 * 호출부가 전국으로 넓히므로, 이름이 하나도 안 맞아도 빈손이 되지는 않는다.
 */
export function facilitySidoNames(regionCode: string | null | undefined): string[] {
  if (!regionCode) return [];
  const canonical = SIDO_CODES[regionCode];
  const extra: Record<string, string[]> = {
    '29': ['전남광주통합특별시'], // 광주광역시
    '46': ['전남광주통합특별시'], // 전라남도
    '42': ['강원도'], // 강원특별자치도 (개편 전 명칭)
    '45': ['전라북도'], // 전북특별자치도 (개편 전 명칭)
  };
  return [...new Set([canonical, ...(extra[regionCode] ?? [])].filter(Boolean))];
}

@Injectable()
export class VectorRetrievalService {
  private readonly logger = new Logger(VectorRetrievalService.name);
  private readonly qdrantClient: QdrantClient;
  private readonly collectionName: string;

  private readonly hybridEnabled: boolean;

  constructor(
    private readonly traceFacade: TraceFacade,
    private readonly config: ConfigService,
    private readonly ragCache: RagCacheService,
    private readonly reranker: RerankerService,
  ) {
    this.hybridEnabled = this.config.get('RAG_HYBRID_SEARCH', 'on') !== 'off';
    this.qdrantClient = new QdrantClient({
      url: this.config.get('QDRANT_URL', 'http://localhost:6333'),
      apiKey: this.config.get('QDRANT_API_KEY'),
    });

    this.collectionName = this.config.get('QDRANT_COLLECTION', 'welfare_policies');
  }

  async searchGeneralWelfare(
    question: string,
    policyIds: string[],
    traceId?: string,
  ): Promise<RetrievalResult> {
    const normalizedQuestion = normalizeCacheText(question);
    const normalizedPolicyIds = [...new Set(policyIds)].sort();
    const { value, hit } = await this.ragCache.getOrLoad<RetrievalResult>({
      namespace: 'vector:general-welfare',
      keyParts: [normalizedQuestion, normalizedPolicyIds],
      ttlSeconds: RETRIEVAL_CACHE_TTL_SECONDS,
      dataVersionScope: 'welfare',
      loader: async () => {
        const sourceFilter = {
          should: [
            { key: 'source', match: { value: 'bokjiro' } },
            { key: 'source', match: { value: 'local_bokjiro' } },
            { key: 'source', match: { value: 'gov24' } },
            { key: 'source', match: { value: 'static_doc' } },
          ],
        };

        // (1) recall: 프로필과 무관하게 질문에 직접 부합하는 정책을 코퍼스 전체에서
        //     dense+sparse 하이브리드로 찾는다 (정책명 렉시컬 매치 포함).
        // (2) personalization: 온톨로지 후보를 같은 쿼리 벡터로 랭킹(하드 임계값 없음).
        const [semanticHits, ontologyHits] = await Promise.all([
          this.hybridSearch({
            text: normalizedQuestion,
            namespace: 'general-welfare',
            limit: GENERAL_WELFARE_SEMANTIC_LIMIT,
            filter: sourceFilter,
            denseScoreThreshold: GENERAL_WELFARE_SEMANTIC_THRESHOLD,
          }),
          normalizedPolicyIds.length > 0
            ? this.embedQueryCached(normalizedQuestion, 'general-welfare').then(
                (queryVector) =>
                  this.qdrantClient.search(this.collectionName, {
                    vector: queryVector,
                    limit: GENERAL_WELFARE_ONTOLOGY_LIMIT,
                    filter: { must: [{ key: 'policyId', match: { any: normalizedPolicyIds } }] },
                    with_payload: true,
                  }),
              )
            : Promise.resolve([] as QdrantHit[]),
        ]);

        // 리랭크 성공 시 두 arm의 점수를 보정 관련성(0~1)으로 교체한 뒤
        // 기존 union+boost 병합을 그대로 태운다. 실패 시 융합/코사인 점수 유지.
        const uniqueHits = [
          ...new Map(
            [...semanticHits, ...ontologyHits].map((hit) => [String(hit.id), hit]),
          ).values(),
        ];
        const rerankScores = await this.rerankScores(normalizedQuestion, uniqueHits);
        const rescore = (hit: QdrantHit): QdrantHit =>
          rerankScores
            ? { ...hit, score: rerankScores.get(String(hit.id)) ?? RERANK_MISSING_SCORE }
            : hit;

        const merged = this.mergeWithOntologyBoost(
          semanticHits.map(rescore),
          ontologyHits.map(rescore),
        );

        this.traceVectorSearch(traceId, 'Qdrant 일반 복지 검색', question, merged, {
          mode: 'union+boost',
          hybrid: this.hybridEnabled,
          reranked: Boolean(rerankScores),
          semanticHits: semanticHits.length,
          ontologyCandidates: normalizedPolicyIds.length,
          ontologyHits: ontologyHits.length,
        });

        return {
          source: 'search_welfare',
          query: question,
          summary:
            merged.length > 0
              ? `일반 복지 정책 후보 ${merged.length}건을 찾았습니다.`
              : '관련 복지 정책을 찾지 못했습니다.',
          items: merged.map((result, index) =>
            toRetrievalItem(result.payload ?? {}, result.score, index),
          ),
        };
      },
    });

    this.traceCacheDecision(traceId, '일반 복지 벡터 검색', hit, 'vector:general-welfare');
    return value;
  }

  async searchYouthPolicies(question: string, traceId?: string): Promise<RetrievalResult> {
    const normalizedQuestion = normalizeCacheText(question);
    const { value, hit } = await this.ragCache.getOrLoad<RetrievalResult>({
      namespace: 'vector:youth-policy',
      keyParts: [normalizedQuestion],
      ttlSeconds: RETRIEVAL_CACHE_TTL_SECONDS,
      dataVersionScope: 'youth',
      loader: async () => {
        const candidates = await this.hybridSearch({
          text: normalizedQuestion,
          namespace: 'youth-policy',
          limit: 12,
          filter: { must: [{ key: 'source', match: { value: 'youth_center' } }] },
          denseScoreThreshold: 0.35,
        });
        const searchResult = await this.rerankHits(normalizedQuestion, candidates, 6);

        this.traceVectorSearch(traceId, 'Qdrant 청년정책 검색', question, searchResult, {
          must: [{ key: 'source', match: { value: 'youth_center' } }],
        });

        return {
          source: 'search_youth_policy',
          query: question,
          summary:
            searchResult.length > 0
              ? `청년정책 후보 ${searchResult.length}건을 찾았습니다.`
              : '관련 청년정책을 찾지 못했습니다.',
          items: searchResult.map((result, index) =>
            toRetrievalItem(result.payload ?? {}, result.score, index),
          ),
        };
      },
    });

    this.traceCacheDecision(traceId, '청년정책 벡터 검색', hit, 'vector:youth-policy');
    return value;
  }

  async searchPolicyEligibility(
    policyName: string,
    profile: UserProfileType | null,
    traceId?: string,
  ): Promise<EligibilityRetrievalResult> {
    const normalizedPolicyName = normalizeCacheText(policyName);
    const { value, hit } = await this.ragCache.getOrLoad<EligibilityRetrievalResult>({
      namespace: 'vector:policy-eligibility',
      keyParts: [normalizedPolicyName, buildProfileCacheFingerprint(profile)],
      ttlSeconds: RETRIEVAL_CACHE_TTL_SECONDS,
      dataVersionScope: 'policy',
      loader: async () => {
        const candidates = await this.hybridSearch({
          text: normalizedPolicyName,
          namespace: 'policy-eligibility',
          limit: 8,
          denseScoreThreshold: 0.5,
        });
        const searchResult = await this.rerankHits(normalizedPolicyName, candidates, 3);

        this.traceVectorSearch(traceId, '정책명 기반 적격성 검색', policyName, searchResult);

        return {
          source: 'check_policy_eligibility',
          query: policyName,
          summary:
            searchResult.length > 0
              ? `적격성 판단용 정책 후보 ${searchResult.length}건을 찾았습니다.`
              : '해당 정책 자료를 찾지 못했습니다.',
          profileSummary: profile ? formatEligibilityProfile(profile) : '프로필 미설정',
          items: searchResult.map((result, index) =>
            toRetrievalItem(result.payload ?? {}, result.score, index),
          ),
        };
      },
    });

    this.traceCacheDecision(traceId, '적격성 벡터 검색', hit, 'vector:policy-eligibility');
    return value;
  }

  async searchHousingAnnouncementVectors(question: string, traceId?: string) {
    const normalizedQuestion = normalizeCacheText(question);
    const { value, hit } = await this.ragCache.getOrLoad<ReturnType<typeof toRetrievalItem>[]>({
      namespace: 'vector:housing-announcements',
      keyParts: [normalizedQuestion],
      ttlSeconds: FAST_MOVING_CACHE_TTL_SECONDS,
      dataVersionScope: 'housing_subscription',
      loader: async () => {
        const candidates = await this.hybridSearch({
          text: normalizedQuestion,
          namespace: 'housing-announcements',
          limit: 12,
          filter: {
            should: [
              { key: 'source', match: { value: 'applyhome' } },
              { key: 'source', match: { value: 'myhome_announcement' } },
              // LH청약플러스 공고. 마이홈 공고(293건)에는 청년 매입임대가
              // 사실상 없어서, 이 소스가 그 공백을 메운다.
              { key: 'source', match: { value: 'lh_notice' } },
              { key: 'source', match: { value: 'applyhome_cmpet' } },
              { key: 'source', match: { value: 'applyhome_stat' } },
            ],
          },
          denseScoreThreshold: 0.35,
        });
        const qdrantRes = await this.rerankHits(normalizedQuestion, candidates, 6);

        this.traceVectorSearch(traceId, 'Qdrant 청약 공고 검색', question, qdrantRes, {
          should: [
            { key: 'source', match: { value: 'applyhome' } },
            { key: 'source', match: { value: 'myhome_announcement' } },
            { key: 'source', match: { value: 'lh_notice' } },
            { key: 'source', match: { value: 'applyhome_cmpet' } },
            { key: 'source', match: { value: 'applyhome_stat' } },
          ],
        });

        return qdrantRes.map((result, index) =>
          toRetrievalItem(result.payload ?? {}, result.score, index),
        );
      },
    });

    this.traceCacheDecision(traceId, '청약 공고 벡터 검색', hit, 'vector:housing-announcements');
    return value;
  }

  async searchRentalSupportVectors(question: string, traceId?: string) {
    const normalizedQuestion = normalizeCacheText(question);
    // try/catch는 캐시 **밖**에 둔다. loader 안에서 오류를 삼켜 []를 돌려주면
    // getOrLoad가 그 빈 배열을 TTL(300초)만큼 캐시에 써버린다. 일시적인 Qdrant·
    // 임베딩 오류 한 번이 "주거 지원" 질문에 5분간 "해당 지원 없음"을 고정시키고,
    // 그 사이에는 Qdrant를 다시 보지도 않는다. loader가 던지면 writeJson이
    // 건너뛰어져 아무것도 캐시되지 않고, 다음 요청이 정상적으로 재시도한다.
    try {
      const { value, hit } = await this.ragCache.getOrLoad<ReturnType<typeof toRetrievalItem>[]>({
        namespace: 'vector:rental-support',
        keyParts: [normalizedQuestion],
        ttlSeconds: FAST_MOVING_CACHE_TTL_SECONDS,
        dataVersionScope: 'rental_support',
        loader: async () => {
          // 기존 소스별 2회 dense 검색(lh 5 + bokjiro 4)을 소스 통합 하이브리드
          // 1회로 합친다. 소스 배분은 리랭커가 관련성으로 정렬하며 자연히 정해진다.
          const candidates = await this.hybridSearch({
            text: normalizedQuestion,
            namespace: 'rental-support',
            limit: 18,
            filter: {
              should: [
                { key: 'source', match: { value: 'lh_housing' } },
                { key: 'source', match: { value: 'bokjiro' } },
                // 매입임대·전세임대·행복주택 모집공고. 단지 정보(lh_housing)는
                // "어디 있는지"만 알려주고 "언제 신청하는지"가 없다.
                { key: 'source', match: { value: 'lh_notice' } },
              ],
            },
            denseScoreThreshold: 0.35,
          });
          const merged = await this.rerankHits(normalizedQuestion, candidates, 9);
          this.traceVectorSearch(traceId, 'Qdrant 주거 지원 검색', question, merged, {
            sources: ['lh_housing', 'bokjiro', 'lh_notice'],
          });
          return merged.map((result, index) =>
            toRetrievalItem(result.payload ?? {}, result.score, index),
          );
        },
      });

      this.traceCacheDecision(traceId, '주거 지원 벡터 검색', hit, 'vector:rental-support');
      return value;
    } catch (error) {
      // 이번 요청만 빈 결과로 넘긴다 — 캐시에는 남지 않는다.
      this.logger.error('임대지원 Qdrant 조회 오류:', error);
      this.traceRetrievalError(traceId, '주거 지원 벡터 검색', error);
      return [];
    }
  }

  async searchWelfareFacilities(
    question: string,
    facilityType: string,
    regionCode: string | null,
    traceId?: string,
  ): Promise<RetrievalResult> {
    const query = facilityType ? `${facilityType} ${question}` : question;
    const normalizedQuery = normalizeCacheText(query);
    const sidoNames = facilitySidoNames(regionCode);
    const { value, hit } = await this.ragCache.getOrLoad<RetrievalResult>({
      namespace: 'vector:welfare-facility',
      keyParts: [normalizedQuery, facilityType, regionCode ?? ''],
      ttlSeconds: RETRIEVAL_CACHE_TTL_SECONDS,
      dataVersionScope: 'facility',
      loader: async () => {
        // 시설은 주소록이다. 전국 4만여 건에서 의미적으로만 고르면 건수가
        // 많은 수도권이 계속 올라온다 — 사용자가 갈 수 없는 시설이다.
        const regionFilter: QdrantFilter | undefined =
          sidoNames.length > 0
            ? {
                should: sidoNames.map((name) => ({
                  key: 'sidoName',
                  match: { value: name },
                })),
              }
            : undefined;

        let scope: 'region' | 'nationwide' = regionFilter ? 'region' : 'nationwide';
        let candidates = await this.hybridSearch({
          text: normalizedQuery,
          namespace: 'welfare-facility',
          limit: 16,
          // 전용 컬렉션이라 source 필터는 필요 없다. 지역만 좁힌다.
          filter: regionFilter,
          collection: FACILITY_COLLECTION,
          denseScoreThreshold: 0.35,
        });
        // 지역 안에 없으면 전국으로 넓힌다. 복지 서비스에서 "없습니다"는
        // 틀리면 사용자가 신청을 포기하는 답이다.
        if (regionFilter && candidates.length === 0) {
          scope = 'nationwide';
          candidates = await this.hybridSearch({
            text: normalizedQuery,
            namespace: 'welfare-facility',
            limit: 16,
            collection: FACILITY_COLLECTION,
            denseScoreThreshold: 0.35,
          });
        }
        const searchResult = await this.rerankHits(normalizedQuery, candidates, 8);

        this.traceVectorSearch(traceId, 'Qdrant 복지시설 검색', query, searchResult, {
          sidoNames,
          scope,
        });

        return {
          source: 'search_welfare_facility',
          query,
          summary:
            searchResult.length > 0
              ? `복지시설 후보 ${searchResult.length}건을 찾았습니다.`
              : '관련 복지시설을 찾지 못했습니다.',
          items: searchResult.map((result, index) =>
            toRetrievalItem(result.payload ?? {}, result.score, index),
          ),
        };
      },
    });

    this.traceCacheDecision(traceId, '복지시설 벡터 검색', hit, 'vector:welfare-facility');
    return value;
  }

  async searchSuggestionNames(profileText: string) {
    const normalizedProfileText = normalizeCacheText(profileText);
    // searchRentalSupportVectors와 같은 이유로 try/catch를 캐시 밖에 둔다.
    // 전에는 .catch(() => [])가 loader 안에 있어서, Qdrant 오류 한 번이 빈
    // 추천 목록을 600초간 캐시에 박아놓았다. 로그조차 없어서 추천이 사라진
    // 것을 알 방법이 없었다.
    try {
      const { value } = await this.ragCache.getOrLoad<string[]>({
        namespace: 'vector:suggestion-names',
        keyParts: [normalizedProfileText],
        ttlSeconds: RETRIEVAL_CACHE_TTL_SECONDS,
        dataVersionScope: 'all',
        loader: async () => {
          const queryVector = await this.embedQueryCached(
            normalizedProfileText,
            'suggestion-names',
          );
          const qdrantResults = await this.qdrantClient.search(this.collectionName, {
            vector: queryVector,
            limit: SUGGESTION_CANDIDATE_LIMIT,
            with_payload: true,
            score_threshold: 0.45,
            filter: { should: SUGGESTION_SOURCES.map((source) => ({
              key: 'source',
              match: { value: source },
            })) },
          });

          // 프로필 텍스트 한 벡터로만 뽑으면 결과가 한 주제(주거·장애인 등)에
          // 쏠려 추천 6칸이 같은 분야로 덮인다. 유사도 순서를 지키되 대분류당
          // 인원을 제한해, 코퍼스에 있는 다른 분야(문화·여가 등)가 노출되게 한다.
          const perCategory = new Map<string, number>();
          const names: string[] = [];
          for (const result of qdrantResults) {
            const payload = (result.payload ?? {}) as Record<string, unknown>;
            const content = ((payload.content ?? payload.text) as string) ?? '';
            const extracted = content.match(
              /\[(?:정책명|서비스명|시설명|단지명|공고명)\]\s*(.+)/,
            )?.[1];
            const name = extracted ? extracted.trim().split('\n')[0].trim() : null;
            if (!name || name.length >= 35 || names.includes(name)) continue;

            // category는 "신체건강,정신건강"처럼 복합값이라 대표(첫) 분류로 묶는다.
            const category =
              (typeof payload.category === 'string' ? payload.category : '')
                .split(',')[0]
                .trim() || '미분류';
            const used = perCategory.get(category) ?? 0;
            if (used >= SUGGESTION_PER_CATEGORY_CAP) continue;

            perCategory.set(category, used + 1);
            names.push(name);
          }

          return names;
        },
      });

      return value;
    } catch (error) {
      // 추천은 부가 기능이라 빈 목록으로 넘긴다 — 다만 캐시에는 남기지 않고
      // 로그는 남긴다.
      this.logger.error('추천 질문 Qdrant 조회 오류:', error);
      return [];
    }
  }

  /**
   * 하이브리드 검색: dense(의미) + sparse(렉시컬 BM25형) 프리페치를 RRF로 융합한다.
   * 정책명 같은 렉시컬 엔티티 검색 미스를 sparse arm이 직접 흡수한다.
   *
   * 폴백 사다리: sparse 인코딩 불가/기능 off → dense 단독. query API 실패
   * (컬렉션에 text_sparse 미백필 등) → dense 단독. 기존 동작보다 나빠지지 않는다.
   *
   * 주의: 융합 점수는 랭크 기반이라 코사인 유사도와 절대값 비교가 불가하다.
   * 최종 점수 보정은 rerankHits가 담당한다.
   */
  private async hybridSearch(params: {
    text: string;
    namespace: string;
    limit: number;
    filter?: QdrantFilter;
    denseScoreThreshold?: number;
    /** 기본은 정책 컬렉션. 시설처럼 분리된 컬렉션은 여기로 지정한다. */
    collection?: string;
  }): Promise<QdrantHit[]> {
    const collection = params.collection ?? this.collectionName;
    const queryVector = await this.embedQueryCached(params.text, params.namespace);

    const denseOnly = () =>
      this.qdrantClient.search(collection, {
        vector: queryVector,
        limit: params.limit,
        filter: params.filter,
        with_payload: true,
        ...(params.denseScoreThreshold !== undefined
          ? { score_threshold: params.denseScoreThreshold }
          : {}),
      });

    const sparse = this.hybridEnabled ? encodeSparseVector(params.text) : null;
    if (!sparse) {
      return denseOnly();
    }

    const prefetchLimit = Math.max(params.limit, 20);
    try {
      const response = await this.qdrantClient.query(collection, {
        prefetch: [
          {
            query: queryVector,
            using: '',
            limit: prefetchLimit,
            filter: params.filter,
            ...(params.denseScoreThreshold !== undefined
              ? { score_threshold: params.denseScoreThreshold }
              : {}),
          },
          {
            query: sparse,
            using: SPARSE_VECTOR_NAME,
            limit: prefetchLimit,
            filter: params.filter,
          },
        ],
        query: { fusion: 'rrf' },
        limit: params.limit,
        with_payload: true,
      });
      return response.points as QdrantHit[];
    } catch (error) {
      this.logger.warn(
        `하이브리드 검색 실패 — dense 단독 폴백 [${params.namespace}]: ${(error as Error).message}`,
      );
      return denseOnly();
    }
  }

  /**
   * LLM 리랭커로 후보를 재채점해 상위 finalLimit개를 돌려준다.
   * 리랭킹 불가·실패 시 기존 순위 그대로 자른다 (기존 동작 대비 후퇴 없음).
   * 성공 시 hit.score가 보정된 관련성 점수(0~1)로 교체되어 하류의
   * 신뢰도 게이트(isRetrievalInsufficient)와 trace 표기에 쓰인다.
   */
  private async rerankHits(
    question: string,
    hits: QdrantHit[],
    finalLimit: number,
  ): Promise<QdrantHit[]> {
    const scores = await this.rerankScores(question, hits);
    if (!scores) return hits.slice(0, finalLimit);

    return hits
      .map((hit) => ({
        ...hit,
        score: scores.get(String(hit.id)) ?? RERANK_MISSING_SCORE,
      }))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, finalLimit);
  }

  private async rerankScores(
    question: string,
    hits: QdrantHit[],
  ): Promise<Map<string, number> | null> {
    if (hits.length === 0) return null;
    return this.reranker.rerank(
      question,
      hits.map((hit) => {
        const payload = (hit.payload ?? {}) as Record<string, unknown>;
        return {
          key: String(hit.id),
          title: typeof payload.policyName === 'string' ? payload.policyName : null,
          content: typeof payload.content === 'string' ? payload.content : null,
        };
      }),
    );
  }

  // 의미검색 결과와 온톨로지 후보를 합치고, 온톨로지에 속한 정책은 점수를
  // 부스트해 상위로 끌어올린다. 점수(score)는 원래 코사인 유사도를 그대로 보존하고
  // 정렬만 부스트된 순위(rank)로 한다.
  private mergeWithOntologyBoost(semanticHits: QdrantHit[], ontologyHits: QdrantHit[]): QdrantHit[] {
    const ontologyIds = new Set(ontologyHits.map((h) => String(h.id)));
    const byKey = new Map<string, { hit: QdrantHit; rank: number }>();

    const consider = (hit: QdrantHit) => {
      const key = String(hit.id);
      const base = hit.score ?? 0;
      const rank = base + (ontologyIds.has(key) ? GENERAL_WELFARE_ONTOLOGY_BOOST : 0);
      const prev = byKey.get(key);
      if (!prev || rank > prev.rank) {
        byKey.set(key, { hit, rank });
      }
    };

    semanticHits.forEach(consider);
    ontologyHits.forEach(consider);

    return [...byKey.values()]
      .sort((a, b) => b.rank - a.rank)
      .slice(0, GENERAL_WELFARE_RESULT_LIMIT)
      .map((entry) => entry.hit);
  }

  private async embedQueryCached(question: string, _namespace: string) {
    // 캐시 키에 네임스페이스를 넣지 않는다.
    //
    // 임베딩 벡터는 (모델, 텍스트, input_type)만으로 정해진다 — 어느 검색에
    // 쓰이는지는 결과에 영향이 없다. 전에는 키가
    // `embedding:${namespace}`였고, 같은 질문으로 general-welfare /
    // youth-policy / housing-announcements / rental-support를 돌리면
    // 똑같은 문장을 네 번 임베딩하고 네 번 과금했다.
    //
    // 공급자는 키에 남긴다 — embeddingModelName()이 'voyage:voyage-4'처럼
    // 공급자를 포함한다. 차원이 다른 벡터를 섞으면 Qdrant가 거부하거나
    // 엉뚱한 이웃을 돌려준다.
    const model = embeddingModelName();
    const { value } = await this.ragCache.getOrLoad<number[]>({
      namespace: 'embedding',
      keyParts: [model, question],
      ttlSeconds: EMBEDDING_CACHE_TTL_SECONDS,
      // 질의는 input_type='query'로 임베딩된다(색인은 'document').
      loader: () => embedQuery(question),
    });

    return value;
  }

  /**
   * 검색 실패를 트레이스에 남긴다.
   *
   * 로그만 남기면 /admin/traces에서는 "결과 0건"으로만 보여서, 정말 데이터가
   * 없는 것과 상류가 터진 것이 구분되지 않는다. 사용자에게는 "해당 지원이
   * 없습니다"가 똑같이 나가므로, 사후에 구분할 수 있는 흔적이 남아야 한다.
   */
  private traceRetrievalError(traceId: string | undefined, title: string, error: unknown) {
    if (!traceId) return;

    this.traceFacade.addEvent(traceId, {
      type: 'error',
      title: `${title} 실패`,
      detail: `검색이 실패해 빈 결과로 진행합니다: ${(error as Error)?.message ?? String(error)}`,
      payload: { recovered: true, emptyResult: true },
    });
  }

  private traceCacheDecision(
    traceId: string | undefined,
    title: string,
    hit: boolean,
    namespace: string,
  ) {
    if (!traceId) return;

    this.traceFacade.addEvent(traceId, {
      type: 'decision',
      title: `${title} ${hit ? 'cache hit' : 'cache miss'}`,
      detail: hit
        ? 'Redis 캐시된 retrieval 결과를 사용했습니다.'
        : 'Redis 캐시 미스로 원본 retrieval을 실행했습니다.',
      payload: {
        cache: 'redis',
        namespace,
      },
    });
  }

  private traceVectorSearch(
    traceId: string | undefined,
    title: string,
    query: string,
    results: Array<{ id?: string | number; score?: number | null; payload?: Record<string, unknown> | null }>,
    filter?: unknown,
  ) {
    if (!traceId) return;

    this.traceFacade.recordVectorSearch(traceId, {
      title,
      query,
      filter,
      hits: results.map((result, index) => {
        const payload = result.payload ?? {};
        const source = typeof payload.source === 'string' ? payload.source : null;
        const policyId = extractPolicyIdFromPayload(payload, index);
        return {
          id: `entity:${policyId}`,
          label: extractTraceLabel(payload, index),
          kind: mapTraceKind(source),
          score: result.score ?? null,
          source,
          meta: {
            policyId,
            source,
            qdrantId: result.id ?? null,
          },
        };
      }),
    });
  }
}
