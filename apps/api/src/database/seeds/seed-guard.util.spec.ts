import { describe, expect, it } from '@jest/globals';
import { assertCollected } from './seed-guard.util';
import { buildIncrementalSyncPlan } from './incremental-sync.util';
import type { QdrantClient } from '@qdrant/js-client-rest';

describe('assertCollected', () => {
  it('1건 이상이면 통과한다', () => {
    expect(() => assertCollected('시설', 1)).not.toThrow();
    expect(() => assertCollected('시설', 12_345)).not.toThrow();
  });

  it('0건이면 던진다 — 조용한 성공을 막는 것이 목적이다', () => {
    expect(() => assertCollected('운영중 사회복지시설', 0)).toThrow(
      /운영중 사회복지시설: 한 건도 받지 못했습니다/,
    );
  });

  it('힌트를 주면 기본 안내 대신 힌트를 넣는다', () => {
    const run = () => assertCollected('정적 제도 문서', 0, '/docs 경로를 확인하세요.');
    expect(run).toThrow(/\/docs 경로를 확인하세요\./);
    expect(run).not.toThrow(/일일 요청 한도/);
  });
});

describe('buildIncrementalSyncPlan 0건 백스톱', () => {
  // scroll이 불리면 안 된다 — 0건 판정은 Qdrant를 건드리기 전에 끝나야 한다.
  function stubClient() {
    const calls: string[] = [];
    const client = {
      scroll: (collectionName: string) => {
        calls.push(collectionName);
        return Promise.resolve({ points: [] });
      },
    } as unknown as QdrantClient;
    return { client, calls };
  }

  it('preparedItems가 비면 기본적으로 던진다', async () => {
    const { client, calls } = stubClient();
    await expect(
      buildIncrementalSyncPlan({
        client,
        collectionName: 'welfare_policies',
        preparedItems: [],
      }),
    ).rejects.toThrow(/welfare_policies: 적재할 항목이 0건입니다/);
    expect(calls).toEqual([]);
  });

  it('allowEmpty를 주면 빈 계획을 돌려준다 — 배치 루프용 탈출구', async () => {
    const { client } = stubClient();
    const plan = await buildIncrementalSyncPlan({
      client,
      collectionName: 'welfare_policies',
      preparedItems: [],
      allowEmpty: true,
    });
    expect(plan).toEqual({
      vectorUpdates: [],
      graphUpdates: [],
      graphOnlyUpdates: [],
      skippedCount: 0,
    });
  });
});
