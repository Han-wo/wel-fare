import { Inject, Injectable, Logger } from '@nestjs/common';
import { Driver } from 'neo4j-driver';
import { expandSidoCodes, expandSidoNames } from '@welfare-ai/shared-utils';
import { TraceFacade } from './trace-facade.service';
import type { RetrievalItem } from './retrieval.types';
import { buildHousingAnnouncementGraph, buildHousingComplexGraph } from './graph-trace-mapper';
import { NEO4J_DRIVER } from './rag.tokens';
import { RagCacheService } from './rag-cache.service';

const HOUSING_GRAPH_CACHE_TTL_SECONDS = 60 * 10;
const UPCOMING_DEADLINES_CACHE_TTL_SECONDS = 60 * 5;

function formatCompactDate(date: Date) {
  return date.toISOString().slice(0, 10).replace(/-/g, '');
}

@Injectable()
export class HousingGraphService {
  private readonly logger = new Logger(HousingGraphService.name);

  constructor(
    @Inject(NEO4J_DRIVER) private readonly neo4jDriver: Driver,
    private readonly ragCache: RagCacheService,
    private readonly traceFacade: TraceFacade,
  ) {}

  async fetchHousingAnnouncements(sidoCode: string, traceId?: string): Promise<RetrievalItem[]> {
    const today = formatCompactDate(new Date());
    // 지역 비교는 코드와 이름을 모두 본다. 시더가 Region 노드를 code로 MERGE하는
    // 쪽과 name으로 MERGE하는 쪽으로 갈려 있었고(실측: LOCATED_IN 31,089건 전부
    // code 없음), 그래서 r.code 단독 비교는 한 건도 매칭되지 않았다.
    // 코드는 개편 전·후를 함께 넘긴다 — 사용자 프로필에 구 코드가 남아 있을 수 있다.
    const sidoCodes = expandSidoCodes(sidoCode);
    const sidoNames = expandSidoNames(sidoCode);
    try {
      const { value, hit } = await this.ragCache.getOrLoad<RetrievalItem[]>({
        namespace: 'graph:housing-announcements',
        keyParts: [sidoCode, today],
        ttlSeconds: HOUSING_GRAPH_CACHE_TTL_SECONDS,
        dataVersionScope: 'housing_subscription',
        loader: async () => {
          const items: RetrievalItem[] = [];
          const session = this.neo4jDriver.session();

          try {
            const annoRes = await session.run(
              `
              MATCH (a:HousingAnnouncement)
              WHERE a.annoDate >= '2025'
              WITH a
              OPTIONAL MATCH (a)-[:AVAILABLE_IN]->(r:Region)
              WITH a, collect(DISTINCT r.name) AS regionNames, collect(DISTINCT r.code) AS regionCodes,
                replace(COALESCE(a.subscptBgnde, ''), '-', '') AS startDate,
                replace(COALESCE(a.subscptEndde, ''), '-', '') AS endDate,
                replace(COALESCE(a.annoDate, ''), '-', '') AS annoDate
              WHERE size($sidoCodes) = 0
                OR any(c IN regionCodes WHERE c IN $sidoCodes)
                OR any(n IN regionNames WHERE n IN $sidoNames)
              RETURN a, regionNames,
                CASE
                  WHEN startDate <> '' AND endDate <> '' AND startDate <= $today AND endDate >= $today THEN 0
                  WHEN startDate <> '' AND startDate > $today THEN 1
                  ELSE 2
                END AS priority,
                annoDate
              ORDER BY priority ASC, annoDate DESC
              LIMIT 20
              `,
              { sidoCodes, sidoNames, today },
            );

            for (const record of annoRes.records) {
              const announcement = record.get('a').properties as Record<string, string>;
              const regionNames = (record.get('regionNames') as string[]).filter(Boolean);
              items.push({
                id: String(announcement.id),
                title: announcement.name,
                source: 'housing_announcement',
                kind: 'HousingAnnouncement',
                score: 0.9,
                content: [
                  `[공고명] ${announcement.name}`,
                  `[유형] ${announcement.suplyTyNm || '청약'} (${announcement.houseTyNm || '공고 참조'})`,
                  regionNames.length ? `[청약지역] ${regionNames.join(', ')}` : '',
                  `[공급세대수] ${announcement.suplyHoCo || ''}세대`,
                  announcement.annoDate ? `[모집공고일] ${announcement.annoDate}` : '',
                  announcement.subscptBgnde
                    ? `[청약접수] ${announcement.subscptBgnde} ~ ${announcement.subscptEndde || ''}`
                    : '',
                  announcement.winnerDate ? `[당첨자발표] ${announcement.winnerDate}` : '',
                  announcement.moveInYM ? `[입주예정] ${announcement.moveInYM}` : '',
                  `[시행기관] ${announcement.insttNm || ''}`,
                  `[신청링크] ${announcement.pcUrl || 'https://www.applyhome.co.kr'}`,
                ]
                  .filter(Boolean)
                  .join('\n'),
                metadata: {
                  ...announcement,
                  regionNames,
                },
              });
            }

            if (traceId) {
              const graph = buildHousingAnnouncementGraph(annoRes.records);
              this.traceFacade.recordGraphWalk(traceId, {
                title: 'Neo4j 청약 공고 탐색',
                detail: `${annoRes.records.length}개의 모집공고 노드를 조회했습니다.`,
                nodes: graph.nodes,
                edges: graph.edges,
              });
            }

            return items;
          } finally {
            await session.close();
          }
        },
      });

      this.traceCacheDecision(
        traceId,
        '청약 공고 그래프 조회',
        hit,
        'graph:housing-announcements',
      );
      return value;
    } catch (error) {
      this.logger.error('청약공고 Neo4j 조회 오류:', error);
      return [];
    }
  }

  async fetchHousingComplexes(sidoCode: string, traceId?: string): Promise<RetrievalItem[]> {
    // 지역 비교는 코드와 이름을 모두 본다. 시더가 Region 노드를 code로 MERGE하는
    // 쪽과 name으로 MERGE하는 쪽으로 갈려 있었고(실측: LOCATED_IN 31,089건 전부
    // code 없음), 그래서 r.code 단독 비교는 한 건도 매칭되지 않았다.
    // 코드는 개편 전·후를 함께 넘긴다 — 사용자 프로필에 구 코드가 남아 있을 수 있다.
    const sidoCodes = expandSidoCodes(sidoCode);
    const sidoNames = expandSidoNames(sidoCode);
    try {
      const { value, hit } = await this.ragCache.getOrLoad<RetrievalItem[]>({
        namespace: 'graph:housing-complexes',
        keyParts: [sidoCode],
        ttlSeconds: HOUSING_GRAPH_CACHE_TTL_SECONDS,
        dataVersionScope: 'rental_support',
        loader: async () => {
          const items: RetrievalItem[] = [];
          const session = this.neo4jDriver.session();

          try {
            const complexRes = await session.run(
              `
              MATCH (h:HousingComplex)-[:LOCATED_IN]->(r:Region)
              WHERE size($sidoCodes) = 0
                OR r.code IN $sidoCodes
                OR r.name IN $sidoNames
              RETURN h, coalesce(r.name, r.code) AS regionName
              ORDER BY h.hshldCo DESC
              LIMIT 5
              `,
              { sidoCodes, sidoNames },
            );

            for (const record of complexRes.records) {
              const complex = record.get('h').properties as Record<string, unknown>;
              const regionName = record.get('regionName') as string;
              items.push({
                id: String(complex.id),
                title: `${regionName} ${String(complex.sigungu ?? '')}`.trim(),
                source: 'housing_complex',
                kind: 'HousingComplex',
                score: 0.85,
                content: [
                  `[단지명] ${regionName} ${String(complex.sigungu ?? '')} 공공임대주택`,
                  `[유형] LH 공공임대단지`,
                  `[주소] ${String(complex.address ?? '')}`,
                  `[세대수] ${String(complex.hshldCo ?? '')}세대`,
                  `[관리기관] ${String(complex.manager ?? '')}`,
                  `[신청링크] https://www.lh.or.kr`,
                ]
                  .filter(Boolean)
                  .join('\n'),
                metadata: { ...complex, regionName },
              });
            }

            if (traceId) {
              const graph = buildHousingComplexGraph(complexRes.records);
              this.traceFacade.recordGraphWalk(traceId, {
                title: 'Neo4j 공공임대단지 탐색',
                detail: `${complexRes.records.length}개의 임대단지 노드를 조회했습니다.`,
                nodes: graph.nodes,
                edges: graph.edges,
              });
            }

            return items;
          } finally {
            await session.close();
          }
        },
      });

      this.traceCacheDecision(
        traceId,
        '공공임대단지 그래프 조회',
        hit,
        'graph:housing-complexes',
      );
      return value;
    } catch (error) {
      this.logger.error('주택단지 Neo4j 조회 오류:', error);
      return [];
    }
  }

  async fetchUpcomingDeadlines(
    sidoCode: string,
    daysAhead: number,
    traceId?: string,
  ): Promise<RetrievalItem[]> {
    const todayDate = new Date();
    const today = formatCompactDate(todayDate);
    const upperDate = formatCompactDate(
      new Date(todayDate.getTime() + daysAhead * 24 * 60 * 60 * 1000),
    );

    // 지역 비교는 코드와 이름을 모두 본다. 시더가 Region 노드를 code로 MERGE하는
    // 쪽과 name으로 MERGE하는 쪽으로 갈려 있었고(실측: LOCATED_IN 31,089건 전부
    // code 없음), 그래서 r.code 단독 비교는 한 건도 매칭되지 않았다.
    // 코드는 개편 전·후를 함께 넘긴다 — 사용자 프로필에 구 코드가 남아 있을 수 있다.
    const sidoCodes = expandSidoCodes(sidoCode);
    const sidoNames = expandSidoNames(sidoCode);

    try {
      const { value, hit } = await this.ragCache.getOrLoad<RetrievalItem[]>({
        namespace: 'graph:upcoming-deadlines',
        keyParts: [sidoCode, daysAhead, today, upperDate],
        ttlSeconds: UPCOMING_DEADLINES_CACHE_TTL_SECONDS,
        dataVersionScope: 'housing_subscription',
        loader: async () => {
          const session = this.neo4jDriver.session();
          try {
            const result = await session.run(
              `
              MATCH (a:HousingAnnouncement)
              WHERE a.subscptBgnde IS NOT NULL AND a.subscptEndde IS NOT NULL
                AND (
                  (replace(a.subscptBgnde, '-', '') <= $today AND replace(a.subscptEndde, '-', '') >= $today)
                  OR (replace(a.subscptBgnde, '-', '') > $today AND replace(a.subscptBgnde, '-', '') <= $upperDate)
                )
              OPTIONAL MATCH (a)-[:AVAILABLE_IN]->(r:Region)
              WITH a, collect(DISTINCT r.name) AS regionNames, collect(DISTINCT r.code) AS regionCodes
              WHERE size($sidoCodes) = 0
                OR any(c IN regionCodes WHERE c IN $sidoCodes)
                OR any(n IN regionNames WHERE n IN $sidoNames)
              RETURN a, regionNames,
                CASE
                  WHEN replace(a.subscptBgnde, '-', '') <= $today AND replace(a.subscptEndde, '-', '') >= $today THEN 0
                  ELSE 1
                END AS priority
              ORDER BY priority ASC, replace(a.subscptBgnde, '-', '') ASC, replace(a.subscptEndde, '-', '') ASC
              LIMIT 15
              `,
              { today, upperDate, sidoCodes, sidoNames },
            );

            const items = result.records.map((record) => {
              const announcement = record.get('a').properties as Record<string, string>;
              const regionNames = (record.get('regionNames') as string[]).filter(Boolean);
              return {
                id: String(announcement.id),
                title: announcement.name,
                source: 'housing_announcement',
                kind: 'HousingAnnouncement',
                score: 0.95,
                content: [
                  `[공고명] ${announcement.name}`,
                  regionNames.length ? `[지역] ${regionNames.join(', ')}` : '',
                  `[청약기간] ${announcement.subscptBgnde} ~ ${announcement.subscptEndde}`,
                  `[공급유형] ${announcement.suplyTyNm || ''}`,
                  `[세대수] ${announcement.suplyHoCo || ''}세대`,
                  announcement.winnerDate ? `[당첨발표] ${announcement.winnerDate}` : '',
                  `[신청링크] ${announcement.pcUrl || 'https://www.applyhome.co.kr'}`,
                ]
                  .filter(Boolean)
                  .join('\n'),
                metadata: {
                  ...announcement,
                  regionNames,
                  daysAhead,
                  availability:
                    announcement.subscptBgnde <= today && announcement.subscptEndde >= today
                      ? 'open'
                      : 'upcoming',
                },
              };
            });

            if (traceId) {
              const graph = buildHousingAnnouncementGraph(result.records);
              this.traceFacade.recordGraphWalk(traceId, {
                title: 'Neo4j 마감 임박 공고 탐색',
                detail: `${items.length}개의 접수 중 공고를 찾았습니다.`,
                nodes: graph.nodes,
                edges: graph.edges,
              });
            }

            return items;
          } finally {
            await session.close();
          }
        },
      });

      this.traceCacheDecision(
        traceId,
        '마감 임박 공고 그래프 조회',
        hit,
        'graph:upcoming-deadlines',
      );
      return value;
    } catch (error) {
      this.logger.error('마감 임박 청약 조회 오류:', error);
      return [];
    }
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
        ? 'Redis 캐시된 그래프 결과를 사용했습니다.'
        : 'Redis 캐시 미스로 Neo4j 조회를 실행했습니다.',
      payload: {
        cache: 'redis',
        namespace,
      },
    });
  }
}
