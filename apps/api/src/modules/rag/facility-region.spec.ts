import { describe, expect, it, jest } from '@jest/globals';
import type { ConfigService } from '@nestjs/config';
import {
  VectorRetrievalService,
  facilitySidoNames,
} from './vector-retrieval.service';
import type { RerankerService } from './reranker.service';

jest.mock('../../common/embedding', () => ({
  embedQuery: async () => [0.1, 0.2, 0.3],
  embeddingModelName: () => 'test:fake-embedding',
  embeddingDimension: () => 3,
}));

/**
 * 복지시설 검색의 지역 스코핑 검증.
 *
 * 시설은 전국 4만여 건의 주소록이라, 의미 유사도만으로 고르면 건수가 많은
 * 수도권이 계속 올라온다. 사용자가 갈 수 없는 시설을 추천하는 셈이다.
 * 그래서 프로필 시도로 좁히고, 그 안에 없으면 전국으로 넓힌다.
 */

type AnyRecord = Record<string, unknown>;

function makeConfig(): ConfigService {
  return {
    get: (key: string, defaultValue?: string) =>
      key === 'RAG_HYBRID_SEARCH' ? 'off' : defaultValue,
  } as unknown as ConfigService;
}

const fakeTraceFacade = {
  addEvent: () => undefined,
  recordVectorSearch: () => undefined,
} as AnyRecord;

const fakeRagCache = {
  getOrLoad: async (params: { loader: () => Promise<unknown> }) => ({
    value: await params.loader(),
    hit: false,
  }),
} as AnyRecord;

type SearchCall = { filter?: unknown };

function makeService(hits: Array<Array<AnyRecord>>) {
  const calls: SearchCall[] = [];
  let round = 0;
  const search = jest.fn(async (_collection: string, params: SearchCall) => {
    calls.push(params);
    return hits[Math.min(round++, hits.length - 1)];
  });

  const service = new VectorRetrievalService(
    fakeTraceFacade as never,
    makeConfig(),
    fakeRagCache as never,
    { rerank: jest.fn(async () => null) } as unknown as RerankerService,
  );
  (service as unknown as AnyRecord).qdrantClient = { search, query: jest.fn() };

  return { service, search, calls };
}

function sidoNamesInFilter(filter: unknown): string[] {
  const should = (filter as { should?: Array<{ match?: { value?: string } }> })
    ?.should;
  return (should ?? []).map((clause) => clause.match?.value ?? '');
}

describe('facilitySidoNames', () => {
  it('일반 시도는 표준 명칭 하나를 돌려준다', () => {
    expect(facilitySidoNames('11')).toEqual(['서울특별시']);
    expect(facilitySidoNames('41')).toEqual(['경기도']);
  });

  it('광주·전남은 통합 명칭을 함께 돌려준다', () => {
    // 시설 API는 구 코드 29/46을 전혀 쓰지 않고 통합 시도명으로만 나온다.
    expect(facilitySidoNames('29')).toEqual(['광주광역시', '전남광주통합특별시']);
    expect(facilitySidoNames('46')).toEqual(['전라남도', '전남광주통합특별시']);
  });

  it('강원·전북은 구 코드로 들어와도 현행 명칭 하나로 맞춘다', () => {
    // 적재된 시도명은 전부 현행 명칭이다 — 실측 41,513건에서 '강원도'·'전라북도'는
    // 0건이었다. 개편 전 명칭을 필터에 넣는 건 아무것도 매칭하지 않는 죽은 조건이었다.
    expect(facilitySidoNames('42')).toEqual(['강원특별자치도']);
    expect(facilitySidoNames('45')).toEqual(['전북특별자치도']);
    expect(facilitySidoNames('51')).toEqual(['강원특별자치도']);
    expect(facilitySidoNames('52')).toEqual(['전북특별자치도']);
  });

  it('지역 미입력이면 빈 배열이다 — 필터를 걸지 않는다', () => {
    expect(facilitySidoNames(null)).toEqual([]);
    expect(facilitySidoNames('')).toEqual([]);
  });

  it('모르는 코드는 빈 배열이다', () => {
    expect(facilitySidoNames('99')).toEqual([]);
  });
});

describe('searchWelfareFacilities 지역 스코핑', () => {
  it('프로필 시도로 좁혀 한 번만 검색한다', async () => {
    const { service, search, calls } = makeService([
      [{ id: 1, score: 0.8, payload: { policyName: '노인복지관' } }],
    ]);

    const result = await service.searchWelfareFacilities('노인복지관', '', '41');

    expect(search).toHaveBeenCalledTimes(1);
    expect(sidoNamesInFilter(calls[0].filter)).toEqual(['경기도']);
    expect(result.items).toHaveLength(1);
  });

  it('지역 안에 없으면 전국으로 한 번 더 넓힌다', async () => {
    const { service, search, calls } = makeService([
      [],
      [{ id: 2, score: 0.7, payload: { policyName: '전국 어딘가의 시설' } }],
    ]);

    const result = await service.searchWelfareFacilities('장애인직업재활', '', '50');

    expect(search).toHaveBeenCalledTimes(2);
    expect(sidoNamesInFilter(calls[0].filter)).toEqual(['제주특별자치도']);
    // 두 번째 호출에는 지역 필터가 없어야 한다.
    expect(calls[1].filter).toBeUndefined();
    expect(result.items).toHaveLength(1);
  });

  it('지역이 없는 프로필은 처음부터 전국으로 검색한다', async () => {
    const { service, search, calls } = makeService([
      [{ id: 3, score: 0.6, payload: { policyName: '아무 시설' } }],
    ]);

    await service.searchWelfareFacilities('복지관', '', null);

    expect(search).toHaveBeenCalledTimes(1);
    expect(calls[0].filter).toBeUndefined();
  });

  it('지역·전국 모두 0건이면 두 번만 호출하고 빈 결과를 돌려준다', async () => {
    const { service, search } = makeService([[], []]);

    const result = await service.searchWelfareFacilities('없는시설', '', '11');

    expect(search).toHaveBeenCalledTimes(2);
    expect(result.items).toEqual([]);
    expect(result.summary).toContain('찾지 못했습니다');
  });
});
