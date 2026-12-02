import { describe, expect, it, jest } from '@jest/globals';
import { embedQuery, embeddingDimension, embeddingModelName } from './embedding';

/**
 * 질의 임베딩의 single-flight 보장.
 *
 * 한 질문이 여러 검색 도구를 동시에 띄우고 그 도구들이 대개 같은 문장을 쓴다.
 * Redis 캐시는 "먼저 끝난 쪽"만 막아주므로, 동시에 출발하면 전부 미스가 되어
 * 같은 요청이 N번 나간다. 그 중복을 프로세스 안에서 막는지 확인한다.
 *
 * 이 스펙은 전역 fetch를 갈아끼운다. 훅(beforeEach) 대신 withStub으로
 * 감싸서, 테스트가 끝나면 원본을 반드시 되돌린다.
 */

const ENV_KEYS = [
  'EMBEDDING_PROVIDER',
  'VOYAGE_API_KEY',
  'VOYAGE_EMBEDDING_MODEL',
  'VOYAGE_OUTPUT_DIMENSION',
  'QDRANT_VECTOR_SIZE',
] as const;

type Fetch = typeof global.fetch;

/** 환경변수와 fetch를 세팅하고, 끝나면 원래대로 되돌린다. */
async function withStub<T>(fetchImpl: Fetch, run: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const origFetch = global.fetch;

  process.env.EMBEDDING_PROVIDER = 'voyage';
  process.env.VOYAGE_API_KEY = 'test-key';
  process.env.VOYAGE_EMBEDDING_MODEL = 'voyage-4';
  process.env.VOYAGE_OUTPUT_DIMENSION = '1024';
  delete process.env.QDRANT_VECTOR_SIZE;
  global.fetch = fetchImpl;

  try {
    return await run();
  } finally {
    global.fetch = origFetch;
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

/** 보낸 input[0]을 기록하는 성공 스텁. */
function recordingFetch(delayMs = 10) {
  const calls: string[] = [];
  const impl = jest.fn(async (_url: unknown, init: unknown) => {
    const body = JSON.parse((init as { body: string }).body) as { input: string[] };
    calls.push(body.input[0]);
    await new Promise((r) => setTimeout(r, delayMs));
    return {
      ok: true,
      json: async () => ({
        data: body.input.map((_t, index) => ({ index, embedding: [0.1, 0.2] })),
        usage: { total_tokens: 4 },
      }),
    };
  }) as unknown as Fetch;
  return { impl, calls };
}

describe('embedQuery single-flight', () => {
  it('같은 텍스트를 동시에 요청하면 API를 한 번만 호출한다', async () => {
    const { impl, calls } = recordingFetch();
    const vectors = await withStub(impl, () =>
      Promise.all([
        embedQuery('서울 청년 월세 지원'),
        embedQuery('서울 청년 월세 지원'),
        embedQuery('서울 청년 월세 지원'),
        embedQuery('서울 청년 월세 지원'),
      ]),
    );

    expect(calls).toHaveLength(1);
    for (const v of vectors) expect(v).toEqual([0.1, 0.2]);
  });

  it('다른 텍스트는 각각 호출한다', async () => {
    const { impl, calls } = recordingFetch();
    await withStub(impl, () =>
      Promise.all([embedQuery('월세 지원'), embedQuery('전세 대출')]),
    );

    expect([...calls].sort()).toEqual(['월세 지원', '전세 대출'].sort());
  });

  it('질의는 input_type=query로 보낸다', async () => {
    let sentType = '';
    const impl = jest.fn(async (_url: unknown, init: unknown) => {
      const body = JSON.parse((init as { body: string }).body) as { input_type: string };
      sentType = body.input_type;
      return {
        ok: true,
        json: async () => ({ data: [{ index: 0, embedding: [1] }], usage: {} }),
      };
    }) as unknown as Fetch;

    await withStub(impl, () => embedQuery('아무 질문'));
    expect(sentType).toBe('query');
  });

  it('실패는 캐시하지 않는다 — 다음 호출이 다시 시도한다', async () => {
    let attempts = 0;
    // 400은 재시도 대상이 아니라 즉시 던진다.
    const impl = jest.fn(async () => {
      attempts += 1;
      return { ok: false, status: 400, text: async () => 'bad request' };
    }) as unknown as Fetch;

    await withStub(impl, async () => {
      await expect(embedQuery('실패 질문')).rejects.toThrow(/400/);
      const first = attempts;
      await expect(embedQuery('실패 질문')).rejects.toThrow(/400/);
      expect(attempts).toBeGreaterThan(first);
    });
  });

  it('차원과 모델명이 공급자를 반영한다', async () => {
    const { impl } = recordingFetch();
    await withStub(impl, () => {
      expect(embeddingDimension()).toBe(1024);
      expect(embeddingModelName()).toBe('voyage:voyage-4');
    });
  });
});
