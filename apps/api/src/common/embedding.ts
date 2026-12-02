/**
 * 임베딩 공급자 — 색인(시드)과 질의(검색) 양쪽의 단일 출처.
 *
 * 왜 계층을 뒀나: 전에는 시드 12개가 각자 `openai.embeddings.create`를
 * 직접 불렀다. 공급자를 바꾸려면 12곳을 고쳐야 했고, 차원이 Qdrant 컬렉션
 * 스키마에 박혀 있어서 한 곳만 어긋나도 조용히 깨진다.
 *
 * EMBEDDING_PROVIDER를 비우면 `local` — services/embedding의 자체 호스팅
 * BGE-M3(1024차원)다. 로컬 개발은 이 경로로 돈을 쓰지 않고 돌린다.
 * 운영(infra/docker-compose.prod.yml)은 EMBEDDING_PROVIDER=voyage를 명시한다.
 * local과 voyage는 둘 다 1024차원이라 컬렉션을 공유한다. openai는 1536이라
 * 공유하지 못한다 — 그 쪽으로 롤백하려면 컬렉션 재생성 + 전체 재임베딩이다.
 *
 * OpenAI에서 옮긴 이유는 임베딩 때문에 전체 파이프라인이 멈춘 적이 있어서다
 * (크레딧 소진).
 *
 * Voyage를 고른 근거:
 *  - 1024차원 / 32k 컨텍스트, 문서에 multilingual 명시
 *  - 첫 200M 토큰 무료 — 전체 재임베딩(코퍼스 ~83M 토큰)이 한도 안에 든다
 *  - `input_type`으로 색인/질의를 구분한다(OpenAI엔 없다). 같은 문장이라도
 *    "찾는 쪽"과 "찾히는 쪽"에 다른 프롬프트가 붙어 검색 품질이 올라간다.
 *    ⚠️ 그래서 호출할 때 kind를 반드시 맞춰야 한다. 색인을 'query'로 넣으면
 *    조용히 품질만 떨어진다.
 *
 * ⚠️ 공급자나 차원을 바꾸면 Qdrant 컬렉션을 다시 만들고 전체를 재임베딩해야
 *    한다(차원이 다른 벡터는 같은 컬렉션에 들어가지 않는다).
 *    scripts/reembed-all.sh 참고.
 */

export type EmbeddingProvider = 'local' | 'voyage' | 'openai';

/** 색인용인지 질의용인지 — Voyage의 input_type으로 전달된다. */
export type EmbeddingInputKind = 'document' | 'query';

const VOYAGE_ENDPOINT = 'https://api.voyageai.com/v1/embeddings';

/** 자체 호스팅 임베딩 서비스(services/embedding). BGE-M3를 감싼 FastAPI. */
const LOCAL_URL = () =>
  (process.env.EMBEDDING_SERVICE_URL ?? 'http://localhost:8099').replace(/\/+$/, '');

/** Voyage 권장 기본 차원. 256/512/1024/2048 중 고를 수 있다. */
const VOYAGE_DEFAULT_DIM = 1024;

/** 한 요청에 넣는 텍스트 수. 너무 키우면 토큰 상한에 걸린다. */
const BATCH_SIZE = Number(process.env.EMBEDDING_BATCH_SIZE ?? 96);

const RETRY_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 800;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function embeddingProvider(): EmbeddingProvider {
  const raw = process.env.EMBEDDING_PROVIDER?.trim().toLowerCase();
  if (raw === 'openai') return 'openai';
  if (raw === 'voyage') return 'voyage';
  return 'local';
}

/** 캐시 키·로그에 쓰는 모델 식별자. 공급자가 달라도 충돌하지 않게 접두사를 붙인다. */
export function embeddingModelName(): string {
  switch (embeddingProvider()) {
    case 'openai':
      return `openai:${process.env.OPENAI_EMBEDDING_MODEL ?? 'text-embedding-3-small'}`;
    case 'voyage':
      return `voyage:${process.env.VOYAGE_EMBEDDING_MODEL ?? 'voyage-4'}`;
    default:
      return `local:${process.env.EMBEDDING_MODEL ?? 'BAAI/bge-m3'}`;
  }
}

/**
 * 벡터 차원. Qdrant 컬렉션 생성과 반드시 같은 값이어야 한다.
 * QDRANT_VECTOR_SIZE로 덮어쓸 수 있다(기존 동작 유지).
 */
export function embeddingDimension(): number {
  const explicit = process.env.QDRANT_VECTOR_SIZE;
  if (explicit) {
    const parsed = Number(explicit);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  switch (embeddingProvider()) {
    case 'openai': {
      const model = process.env.OPENAI_EMBEDDING_MODEL ?? 'text-embedding-3-small';
      return model === 'text-embedding-3-large' ? 3072 : 1536;
    }
    case 'voyage': {
      const dim = Number(process.env.VOYAGE_OUTPUT_DIMENSION ?? VOYAGE_DEFAULT_DIM);
      return Number.isFinite(dim) && dim > 0 ? dim : VOYAGE_DEFAULT_DIM;
    }
    default:
      // BGE-M3의 고정 차원. 모델을 바꾸면 여기와 컬렉션을 같이 고쳐야 한다.
      return Number(process.env.EMBEDDING_DIMENSION ?? 1024);
  }
}

function requireKey(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `${name}가 없습니다. 임베딩 공급자가 '${embeddingProvider()}'입니다 — ` +
        `키를 넣거나 EMBEDDING_PROVIDER를 바꾸세요.`,
    );
  }
  return value;
}

function isRetryable(status: number): boolean {
  // 429(레이트 리밋)와 5xx만 재시도한다. 400대는 고쳐야 할 요청이다.
  return status === 429 || status >= 500;
}

async function voyageBatch(
  texts: string[],
  kind: EmbeddingInputKind,
): Promise<number[][]> {
  const key = requireKey('VOYAGE_API_KEY');
  const model = process.env.VOYAGE_EMBEDDING_MODEL ?? 'voyage-4';

  let lastError: unknown;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    let response: Response;
    try {
      response = await fetch(VOYAGE_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          input: texts,
          model,
          input_type: kind,
          output_dimension: embeddingDimension(),
          // 32k 컨텍스트를 넘는 문서는 잘라서 보낸다(요청 전체가 실패하는 것보다 낫다).
          truncation: true,
        }),
      });
    } catch (error) {
      // 네트워크 단절 — 재시도 대상.
      lastError = error;
      if (attempt === RETRY_ATTEMPTS) break;
      await sleep(RETRY_BASE_DELAY_MS * attempt);
      continue;
    }

    if (response.ok) {
      const body = (await response.json()) as {
        data?: { index: number; embedding: number[] }[];
      };
      const rows = body.data;
      if (!rows || rows.length !== texts.length) {
        throw new Error(
          `Voyage 응답 개수 불일치: 보낸 ${texts.length}개, 받은 ${rows?.length ?? 0}개`,
        );
      }
      // index 순서를 신뢰하지 않고 명시적으로 되돌린다.
      const out: number[][] = new Array(texts.length);
      for (const row of rows) out[row.index] = row.embedding;
      return out;
    }

    const text = await response.text();
    lastError = new Error(`Voyage ${response.status}: ${text.slice(0, 300)}`);
    if (!isRetryable(response.status) || attempt === RETRY_ATTEMPTS) break;
    await sleep(RETRY_BASE_DELAY_MS * attempt);
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * 자체 호스팅 서비스 호출. 레이트 리밋이 없으므로 재시도는 네트워크와
 * 기동 지연만 흡수하면 된다(모델 로드에 수십 초 걸릴 수 있어 503을 재시도한다).
 */
async function localBatch(
  texts: string[],
  kind: EmbeddingInputKind,
): Promise<number[][]> {
  const url = `${LOCAL_URL()}/embed`;

  let lastError: unknown;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texts, kind }),
      });

      if (response.ok) {
        const body = (await response.json()) as { embeddings?: number[][] };
        const rows = body.embeddings;
        if (!rows || rows.length !== texts.length) {
          throw new Error(
            `임베딩 서비스 응답 개수 불일치: 보낸 ${texts.length}개, 받은 ${rows?.length ?? 0}개`,
          );
        }
        return rows;
      }

      const text = await response.text();
      lastError = new Error(`임베딩 서비스 ${response.status}: ${text.slice(0, 300)}`);
      // 503은 모델 로드 중 — 기다렸다 다시 친다.
      if (!isRetryable(response.status) && response.status !== 503) break;
    } catch (error) {
      lastError = error;
    }
    if (attempt === RETRY_ATTEMPTS) break;
    await sleep(RETRY_BASE_DELAY_MS * attempt);
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`임베딩 서비스(${url})에 연결하지 못했습니다`);
}

async function openaiBatch(texts: string[]): Promise<number[][]> {
  // OpenAI 경로는 롤백·비교용으로 남겨둔다. input_type 개념이 없어 kind를 쓰지 않는다.
  const key = requireKey('OPENAI_API_KEY');
  const model = process.env.OPENAI_EMBEDDING_MODEL ?? 'text-embedding-3-small';

  let lastError: unknown;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    const response = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ input: texts, model }),
    });

    if (response.ok) {
      const body = (await response.json()) as {
        data: { index: number; embedding: number[] }[];
      };
      const out: number[][] = new Array(texts.length);
      for (const row of body.data) out[row.index] = row.embedding;
      return out;
    }

    const text = await response.text();
    lastError = new Error(`OpenAI ${response.status}: ${text.slice(0, 300)}`);
    if (!isRetryable(response.status) || attempt === RETRY_ATTEMPTS) break;
    await sleep(RETRY_BASE_DELAY_MS * attempt);
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * 텍스트 여러 개를 임베딩한다. 배치 상한을 넘으면 알아서 쪼갠다.
 *
 * `kind`는 반드시 용도에 맞춰야 한다 — 색인은 'document', 검색 질의는 'query'.
 */
export async function embedTexts(
  texts: string[],
  kind: EmbeddingInputKind,
): Promise<number[][]> {
  if (!texts.length) return [];

  const provider = embeddingProvider();
  const out: number[][] = [];

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const slice = texts.slice(i, i + BATCH_SIZE);
    const vectors =
      provider === 'openai'
        ? await openaiBatch(slice)
        : provider === 'voyage'
          ? await voyageBatch(slice, kind)
          : await localBatch(slice, kind);
    out.push(...vectors);
  }

  return out;
}

/** 색인용 — 시드가 쓴다. */
export function embedDocuments(texts: string[]): Promise<number[][]> {
  return embedTexts(texts, 'document');
}

/**
 * 진행 중인 질의 임베딩 — 같은 텍스트가 동시에 들어오면 한 번만 호출한다.
 *
 * 왜 필요한가: 한 질문이 여러 검색 도구를 동시에 띄우고, 그 도구들이 대개
 * 같은 질문 문장을 쓴다. Redis 캐시만으로는 못 막는다 — 동시에 출발하면
 * 아직 아무도 결과를 쓰지 않았으므로 전부 미스가 되어 같은 요청이 N번 나간다
 * (thundering herd). 레이트 리밋이 빡빡할 때 특히 치명적이다.
 */
const inFlight = new Map<string, Promise<number[]>>();

/** 검색 질의용 — 리트리버가 쓴다. */
export function embedQuery(text: string): Promise<number[]> {
  const key = `${embeddingModelName()}\u0000query\u0000${text}`;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const task = embedTexts([text], 'query')
    .then(([vector]) => {
      if (!vector) throw new Error('임베딩 결과가 비었습니다');
      return vector;
    })
    .finally(() => {
      // 성공이든 실패든 즉시 비운다 — 실패를 캐시하면 다음 질문까지 같이 죽는다.
      inFlight.delete(key);
    });

  inFlight.set(key, task);
  return task;
}
