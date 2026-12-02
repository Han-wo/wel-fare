/**
 * Qdrant 컬렉션 재생성 — 임베딩 공급자/차원을 바꿀 때 쓰는 1회성 마이그레이션.
 *
 * 왜 필요한가: 차원이 다른 벡터는 같은 컬렉션에 들어가지 않는다. OpenAI
 * text-embedding-3-small(1536) → Voyage voyage-4(1024)처럼 바뀌면 컬렉션을
 * 새로 만들어야 한다.
 *
 * ⚠️ 파괴적이다. 두 컬렉션의 포인트를 전부 지운다.
 *    실행하려면 CONFIRM_RECREATE=yes 를 줘야 한다.
 *
 * 지운 뒤 시드를 다시 돌리면 전체가 재임베딩된다 — 증분 판단 기준인
 * syncHash가 Qdrant 페이로드에 들어 있어서, 포인트가 없으면 전부 "변경됨"으로
 * 보기 때문이다(Postgres 행은 그대로 남아 있어도 된다).
 *
 * 실행: CONFIRM_RECREATE=yes pnpm --filter @welfare-ai/api run db:recreate:qdrant
 */
import { QdrantClient } from '@qdrant/js-client-rest';
import { POLICY_COLLECTION, FACILITY_COLLECTION } from '../../common/qdrant-collections';
import {
  embeddingDimension,
  embeddingModelName,
  embeddingProvider,
} from '../../common/embedding';
import { SPARSE_VECTOR_NAME } from '../../common/sparse-vector';

const QDRANT_URL = process.env.QDRANT_URL ?? 'http://localhost:6333';
const QDRANT_API_KEY = process.env.QDRANT_API_KEY;

/** 모든 검색이 이 필드로 범위를 좁힌다. 인덱스가 없으면 전체 스캔으로 떨어진다. */
const PAYLOAD_INDEXES = ['category', 'status', 'policyId', 'source'] as const;

/**
 * int8 스칼라 양자화.
 *
 * 1024차원 float32 × 83,242 포인트 = 325MB가 전부 메모리에 올라간다.
 * Oracle 무료 등급 VM에서는 이것만으로도 부담이다. 양자화하면 검색에
 * 쓰이는 벡터가 81MB로 줄고(4분의 1), 원본 float32는 디스크에 남아
 * 상위 후보 재채점(rescore)에만 쓰인다 — 정확도를 버리지 않는다.
 *
 * quantile 0.99: 양 끝 1%를 잘라 이상치가 스케일을 망치지 않게 한다.
 * always_ram: 양자화 벡터는 항상 메모리에 둔다(이게 이 설정의 목적).
 *
 * QDRANT_QUANTIZATION=off 로 끌 수 있다.
 */
const QUANTIZATION_ON = process.env.QDRANT_QUANTIZATION !== 'off';

const QUANTIZATION_CONFIG = {
  scalar: { type: 'int8' as const, quantile: 0.99, always_ram: true },
};

type Target = {
  name: string;
  /** sparse 벡터 설정 — 현재 운영 설정을 그대로 복제한다. */
  sparse: Record<string, unknown>;
};

const TARGETS: Target[] = [
  // 정책 컬렉션은 idf modifier가 켜져 있다(qdrant-sparse-backfill이 설정).
  { name: POLICY_COLLECTION, sparse: { modifier: 'idf' } },
  // 시설 컬렉션은 modifier 없이 만들어져 있다. 지금 바꾸면 검색 동작이
  // 함께 변해서, 이 마이그레이션에서는 있는 그대로 복제한다.
  { name: FACILITY_COLLECTION, sparse: {} },
];

async function recreate(client: QdrantClient, target: Target, size: number) {
  const existing = await client.getCollections();
  if (existing.collections.some((c) => c.name === target.name)) {
    const info = await client.getCollection(target.name);
    console.log(`  🗑️  '${target.name}' 삭제 (포인트 ${info.points_count ?? '?'}개)`);
    await client.deleteCollection(target.name);
  }

  await client.createCollection(target.name, {
    // on_disk: 원본 float32는 디스크에 둔다. 양자화 벡터가 메모리에서
    // 검색을 처리하고, 원본은 재채점에만 읽힌다.
    vectors: { size, distance: 'Cosine', on_disk: QUANTIZATION_ON },
    sparse_vectors: { [SPARSE_VECTOR_NAME]: { ...target.sparse } },
    optimizers_config: { default_segment_number: 2 },
    ...(QUANTIZATION_ON ? { quantization_config: QUANTIZATION_CONFIG } : {}),
  });

  for (const field of PAYLOAD_INDEXES) {
    await client.createPayloadIndex(target.name, {
      field_name: field,
      field_schema: 'keyword',
    });
  }

  console.log(
    `  ✅ '${target.name}' 생성 — dense ${size}차원 / sparse ${SPARSE_VECTOR_NAME}` +
      `${target.sparse.modifier ? ` (${String(target.sparse.modifier)})` : ''}` +
      ` / payload 인덱스 ${PAYLOAD_INDEXES.length}개` +
      `${QUANTIZATION_ON ? ' / int8 양자화' : ''}`,
  );
}

async function main() {
  const size = embeddingDimension();

  console.log('');
  console.log('임베딩 공급자:', embeddingProvider());
  console.log('모델:', embeddingModelName());
  console.log('차원:', size);
  console.log('양자화:', QUANTIZATION_ON ? 'int8 (원본은 디스크)' : '없음');
  console.log('대상 컬렉션:', TARGETS.map((t) => t.name).join(', '));
  console.log('');

  if (process.env.CONFIRM_RECREATE !== 'yes') {
    console.error(
      '중단 — 이 작업은 위 컬렉션의 포인트를 전부 지웁니다.\n' +
        '실행하려면 CONFIRM_RECREATE=yes 를 주세요.',
    );
    process.exitCode = 1;
    return;
  }

  const client = new QdrantClient({ url: QDRANT_URL, apiKey: QDRANT_API_KEY });
  for (const target of TARGETS) {
    await recreate(client, target, size);
  }

  console.log('');
  console.log('다음: 시드를 다시 돌려 전체를 재임베딩하세요 — pnpm db:sync:all');
  console.log('');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
