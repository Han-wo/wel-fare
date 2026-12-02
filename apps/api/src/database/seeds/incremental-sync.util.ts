import { createHash } from 'crypto';
import { QdrantClient } from '@qdrant/js-client-rest';
import type { Driver } from 'neo4j-driver';

// 한 정책이 가질 수 있는 조각 수 상한(여유분 포함). 실측 최대 4조각.
const CHUNK_MAX_PIECES = 8;

const LOOKUP_CHUNK_SIZE = 100;
const QDRANT_RETRY_DELAY_MS = 600;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function uniq(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableQdrantError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /(fetch failed|socketerror|other side closed|econnreset|etimedout|und_err|429|5\d\d)/i.test(
    message,
  );
}

async function withQdrantRetry<T>(task: () => Promise<T>, attempts = 4): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      if (!isRetryableQdrantError(error) || attempt === attempts - 1) {
        throw error;
      }
      await sleep(QDRANT_RETRY_DELAY_MS * (attempt + 1));
    }
  }

  throw lastError;
}

function assertCypherIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`Invalid Cypher identifier: ${value}`);
  }
  return value;
}

export function makeSyncHash(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('hex');
}

export interface PreparedSyncItem<T> {
  item: T;
  policyId: string;
  content: string;
  syncHash: string;
  graphId?: string;
}

export interface IncrementalSyncPlan<
  TPrepared extends PreparedSyncItem<unknown>,
> {
  vectorUpdates: TPrepared[];
  graphUpdates: TPrepared[];
  graphOnlyUpdates: TPrepared[];
  skippedCount: number;
}

export async function fetchExistingQdrantSyncHashes(
  client: QdrantClient,
  collectionName: string,
  policyIds: string[],
): Promise<Map<string, string>> {
  const syncHashes = new Map<string, string>();

  for (const idChunk of chunk(uniq(policyIds), LOOKUP_CHUNK_SIZE)) {
    let offset: string | number | Record<string, unknown> | undefined;

    do {
      const response = await withQdrantRetry(() =>
        client.scroll(collectionName, {
          filter: {
            should: idChunk.map((policyId) => ({
              key: 'policyId',
              match: { value: policyId },
            })),
          },
          // 청킹 이후 정책 하나가 포인트 여러 개를 갖는다. limit을 정책 수로
          // 잡으면 뒤쪽 조각을 못 읽어 "해시 없음"으로 보고 매번 재적재한다.
          // 조각 상한(CHUNK_MAX_PIECES)을 곱해 여유를 둔다.
          limit: idChunk.length * CHUNK_MAX_PIECES,
          offset,
          with_payload: true,
          with_vector: false,
        }),
      );

      for (const point of response.points ?? []) {
        const payload = (point.payload ?? {}) as Record<string, unknown>;
        const policyId = String(payload.policyId ?? '');
        if (policyId) {
          syncHashes.set(policyId, String(payload.syncHash ?? ''));
        }
      }

      offset = ((response as Record<string, unknown>).next_page_offset ??
        undefined) as string | number | Record<string, unknown> | undefined;
    } while (offset != null);
  }

  return syncHashes;
}

export async function fetchExistingNeo4jSyncHashes(
  driver: Driver,
  label: string,
  ids: string[],
  idProperty = 'id',
  hashProperty = 'syncHash',
): Promise<Map<string, string>> {
  const safeLabel = assertCypherIdentifier(label);
  const safeIdProperty = assertCypherIdentifier(idProperty);
  const safeHashProperty = assertCypherIdentifier(hashProperty);
  const syncHashes = new Map<string, string>();
  const session = driver.session();

  try {
    for (const idChunk of chunk(uniq(ids), LOOKUP_CHUNK_SIZE)) {
      const result = await session.run(
        `
        MATCH (n:${safeLabel})
        WHERE n.${safeIdProperty} IN $ids
        RETURN n.${safeIdProperty} AS id, n.${safeHashProperty} AS syncHash
        `,
        { ids: idChunk },
      );

      for (const record of result.records) {
        const id = String(record.get('id') ?? '');
        if (id) {
          syncHashes.set(id, String(record.get('syncHash') ?? ''));
        }
      }
    }
  } finally {
    await session.close();
  }

  return syncHashes;
}

export async function buildIncrementalSyncPlan<
  TPrepared extends PreparedSyncItem<unknown>,
>(params: {
  client: QdrantClient;
  collectionName: string;
  preparedItems: TPrepared[];
  driver?: Driver;
  graphLabel?: string;
  graphIdProperty?: string;
  graphHashProperty?: string;
  /**
   * 빈 preparedItems를 허용한다. 배치 루프 안에서 호출하는 시더만 켠다 —
   * 그런 시더는 수집 직후 assertCollected로 따로 막는다. seed-guard.util.ts 참고.
   */
  allowEmpty?: boolean;
}): Promise<IncrementalSyncPlan<TPrepared>> {
  const {
    client,
    collectionName,
    preparedItems,
    driver,
    graphLabel,
    graphIdProperty = 'id',
    graphHashProperty = 'syncHash',
    allowEmpty = false,
  } = params;

  // 0건 계획은 "바뀐 게 없다"와 구분되지 않는다. 호출부의 0건 가드를 빼먹은
  // 시더가 조용히 SUCCESS로 끝나는 것을 여기서 막는다 — seed-guard.util.ts 참고.
  if (!allowEmpty && preparedItems.length === 0) {
    throw new Error(
      `${collectionName}: 적재할 항목이 0건입니다 — 상류 수집 실패로 보고 중단합니다. ` +
        '정상적으로 0건일 수 있는 호출이면 allowEmpty: true를 넘기세요.',
    );
  }

  const vectorHashes = await fetchExistingQdrantSyncHashes(
    client,
    collectionName,
    preparedItems.map((item) => item.policyId),
  );
  const vectorUpdates = preparedItems.filter(
    (item) => vectorHashes.get(item.policyId) !== item.syncHash,
  );

  if (!driver || !graphLabel) {
    return {
      vectorUpdates,
      graphUpdates: [],
      graphOnlyUpdates: [],
      skippedCount: preparedItems.length - vectorUpdates.length,
    };
  }

  const graphHashes = await fetchExistingNeo4jSyncHashes(
    driver,
    graphLabel,
    preparedItems.map((item) => item.graphId ?? item.policyId),
    graphIdProperty,
    graphHashProperty,
  );
  const graphUpdates = preparedItems.filter(
    (item) =>
      graphHashes.get(item.graphId ?? item.policyId) !== item.syncHash,
  );
  const vectorPolicyIds = new Set(
    vectorUpdates.map((item) => item.policyId),
  );
  const graphOnlyUpdates = graphUpdates.filter(
    (item) => !vectorPolicyIds.has(item.policyId),
  );
  const touchedPolicyIds = new Set([
    ...vectorUpdates.map((item) => item.policyId),
    ...graphUpdates.map((item) => item.policyId),
  ]);

  return {
    vectorUpdates,
    graphUpdates,
    graphOnlyUpdates,
    skippedCount: preparedItems.length - touchedPolicyIds.size,
  };
}
