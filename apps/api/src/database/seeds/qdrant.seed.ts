import { QdrantClient } from '@qdrant/js-client-rest';
// 차원은 임베딩 공급자가 정한다 — 컬렉션과 벡터가 어긋나면 적재가 전부 실패한다.
import { embeddingDimension } from '../../common/embedding';


async function seedQdrant() {
  const client = new QdrantClient({
    url: process.env.QDRANT_URL ?? 'http://localhost:6333',
    apiKey: process.env.QDRANT_API_KEY,
  });

  const collectionName = process.env.QDRANT_COLLECTION ?? 'welfare_policies';

  const collections = await client.getCollections();
  const exists = collections.collections.some((c) => c.name === collectionName);

  if (!exists) {
    await client.createCollection(collectionName, {
      vectors: { size: embeddingDimension(), distance: 'Cosine' },
      optimizers_config: { default_segment_number: 2 },
    });

    await client.createPayloadIndex(collectionName, {
      field_name: 'category',
      field_schema: 'keyword',
    });
    await client.createPayloadIndex(collectionName, {
      field_name: 'status',
      field_schema: 'keyword',
    });
    await client.createPayloadIndex(collectionName, {
      field_name: 'policyId',
      field_schema: 'keyword',
    });
    // 모든 검색이 source로 범위를 좁힌다(일반복지 4종, 청약 4종 등).
    // 인덱스가 없으면 필터가 전체 스캔으로 떨어진다.
    await client.createPayloadIndex(collectionName, {
      field_name: 'source',
      field_schema: 'keyword',
    });

    console.log(`✅ Qdrant 컬렉션 '${collectionName}' 생성 완료`);
  } else {
    console.log(`ℹ️  Qdrant 컬렉션 '${collectionName}' 이미 존재`);
  }
}

seedQdrant().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
