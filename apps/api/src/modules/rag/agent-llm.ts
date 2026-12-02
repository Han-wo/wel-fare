import { ChatAnthropic } from '@langchain/anthropic';

/**
 * 그래프용 ChatAnthropic 팩토리.
 *
 * 배경: 원래는 gpt-5-mini(ChatOpenAI)를 썼다. reasoning 모델이라 첫 토큰까지
 * 오래 걸려서, 같은 프롬프트로 실측한 답변 생성 TTFB가
 *   기본 9.45s / effort 'low' 2.10s / effort 'minimal' 1.00s 였고,
 * 파이프라인 전체 TTFB 35초의 대부분이 답변 노드의 reasoning이었다.
 * 그래서 등급을 둘로 나눠 낮춰 썼다.
 *
 * 지금은 Claude(Opus 5.5)로 옮겼다. 등급을 나눈 이유는 그대로 유효하다 —
 * Opus 5.5도 thinking을 끌 수 없고(끄면 400), 깊이는 effort로만 조절한다.
 * 기본 effort가 'medium'이라 그대로 두면 답변이 느려지므로 명시적으로 낮춘다.
 * 실측(effort 'low'): invoke 0.78s / stream 첫 청크 ~0.8s.
 *
 * 두 등급:
 *  - agent: 도구 선택 + ReAct 루프의 답변. 도구 선택 판단이 섞여 'low'.
 *  - answer: 이미 모인 근거를 형식에 맞춰 옮겨 쓰는 일뿐이라 'low'.
 * 둘 다 환경변수로 덮어쓸 수 있다.
 *
 * ⚠️ Opus 5.5에는 'minimal' effort가 없다(low|medium|high|xhigh|max).
 *    예전 RAG_ANSWER_REASONING_EFFORT=minimal 설정이 남아 있으면 'low'로 읽는다.
 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const VALID_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

function resolveEffort(raw: string | undefined, fallback: Effort): Effort {
  const value = raw?.trim();
  if (!value) return fallback;
  // OpenAI 시절 값 호환: 'minimal'은 Claude에 없으므로 가장 낮은 단계로.
  if (value === 'minimal') return 'low';
  return VALID_EFFORTS.includes(value as Effort) ? (value as Effort) : fallback;
}

/**
 * Claude 5.5 세대를 @langchain/anthropic 0.3 라인으로 호출하기 위한 설정.
 *
 * 왜 이렇게 생겼나 — 0.3.34는 "샘플링 파라미터(temperature·top_p·top_k)를
 * 빼는 분기"를 `thinking.type === 'enabled'`일 때만 타고, 그 밖에는 모델명
 * allowlist(opus-4-1 / sonnet-4-5 / haiku-4-5)로만 판단한다. 5.5 세대는
 * 어느 쪽에도 안 걸려서 그냥 두면 `top_p: -1`, `temperature`를 함께 보내고
 * API가 400으로 거부한다("top_p must be >= 0.95 or unset when thinking is
 * enabled"). thinking을 adaptive로 줘도 분기를 안 타서 같은 400이 난다.
 *
 * 그래서 두 단계로 맞춘다:
 *  1) `thinking: {type:'enabled', budget_tokens}` 로 샘플링을 빼는 분기를 탄다.
 *  2) 그 분기는 body 마지막에 `...invocationKwargs`를 펼치므로, 거기서
 *     thinking을 `{type:'adaptive'}`로 덮어쓰고 output_config.effort를 싣는다.
 *     (Opus 5.5는 budget_tokens를 그대로 보내면 400이다.)
 *
 * topK·topP·temperature는 건드리지 않는다 — 1)의 분기가 기본값(-1/-1/1)을
 * 확인하고 다른 값이면 즉시 throw하기 때문이다.
 *
 * @langchain/core를 1.x로 올리고 @langchain/anthropic 1.6+로 가면 이 우회는
 * 필요 없어진다. 다만 그러면 langgraph·openai 패키지까지 같이 올려야 한다.
 */
export function createClaudeModel(opts: {
  model: string;
  effort: Effort;
  streaming?: boolean;
  maxTokens?: number;
  maxRetries?: number;
  apiKey?: string;
}) {
  return new ChatAnthropic({
    model: opts.model,
    maxTokens: opts.maxTokens ?? 8192,
    streaming: opts.streaming ?? false,
    ...(opts.maxRetries === undefined ? {} : { maxRetries: opts.maxRetries }),
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    // (1) 샘플링 파라미터를 빼는 분기로 들어가기 위한 값.
    thinking: { type: 'enabled', budget_tokens: 1024 },
    // (2) 실제로 전송되는 값 — body 마지막에 펼쳐져 위를 덮어쓴다.
    invocationKwargs: {
      thinking: { type: 'adaptive' },
      output_config: { effort: opts.effort },
    },
    // 0.3.34의 타입에는 output_config가 없다. 런타임에는 그대로 전달된다.
  } as unknown as ConstructorParameters<typeof ChatAnthropic>[0]);
}

/** 대화 답변용 메인 모델. */
export function chatModelName() {
  return process.env.ANTHROPIC_CHAT_MODEL ?? 'claude-opus-5-5';
}

/** 라우팅·재순위·질문 압축처럼 판단이 가벼운 보조 작업용 소형 모델. */
export function smallModelName() {
  return process.env.ANTHROPIC_SMALL_MODEL ?? 'claude-haiku-5-5';
}

/** 도구를 바인딩해 쓰는 ReAct 에이전트용. */
export function createAgentLlm() {
  return createClaudeModel({
    model: chatModelName(),
    effort: resolveEffort(
      process.env.RAG_AGENT_EFFORT ?? process.env.RAG_AGENT_REASONING_EFFORT,
      'low',
    ),
    streaming: true,
  });
}

/** 도구 없이 근거를 답변으로 옮겨 쓰는 용도(예산 소진 답변·정정 부록). */
export function createAnswerLlm() {
  return createClaudeModel({
    model: chatModelName(),
    effort: resolveEffort(
      process.env.RAG_ANSWER_EFFORT ?? process.env.RAG_ANSWER_REASONING_EFFORT,
      'low',
    ),
    streaming: true,
  });
}

/** 그래프 노드 시그니처에서 쓰는 LLM 타입. */
export type GraphLlm = ReturnType<typeof createAnswerLlm>;

/**
 * LLM 메시지에서 사람이 읽을 텍스트만 뽑는다.
 *
 * ⚠️ OpenAI와 Claude의 content 모양이 다르다.
 *   OpenAI  : content가 문자열
 *   Claude  : content가 블록 배열 — thinking 블록과 text 블록이 섞여 온다
 *
 * Opus 5.5는 thinking을 끌 수 없고 기본 display가 'omitted'라, 본문이 빈
 * thinking 블록이 먼저 흘러온다. 예전처럼 `typeof content === 'string'`으로
 * 거르면 Claude 응답이 통째로 버려져 답변이 빈 문자열이 된다(실제로 그래서
 * 모든 답변이 empty_answer로 감지돼 HITL로 넘어갔다).
 *
 * type이 'text'인 블록만 모은다 — thinking은 사용자에게 보여줄 내용이 아니다.
 */
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  let out = '';
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const typed = block as { type?: unknown; text?: unknown };
    if (typed.type === 'text' && typeof typed.text === 'string') {
      out += typed.text;
    }
  }
  return out;
}
