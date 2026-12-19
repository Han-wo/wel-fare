'use client';

import { useState, useCallback, useEffect, useRef } from 'react';
import type { ChatMessage } from '@welfare-ai/shared-types';
import { createParser, type ParsedEvent } from 'eventsource-parser';
import { api, fetchWithAuth } from '../lib/api';
import {
  CHAT_SESSION_CLOSE_REQUESTED,
  emitChatSessionsUpdated,
} from '../lib/chat-events';

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000';

export type HitlChoice = {
  id: string;
  label: string;
  description?: string;
};

export type HitlQuestion = {
  id: string;
  fieldKey: string;
  prompt: string;
  choices: HitlChoice[];
  allowCustom: boolean;
  allowSkip: boolean;
};

export type HitlQuestionnaire = {
  id: string;
  reason: 'missing_profile' | 'empty_retrieval' | 'low_relevance' | 'ambiguous_intent';
  detail: string;
  questions: HitlQuestion[];
};

const readStoredHitl = (sessionId: string): HitlQuestionnaire | null => {
  if (typeof window === 'undefined') return null;

  const raw = window.sessionStorage.getItem(`hitl:${sessionId}`);
  if (!raw) return null;

  try {
    return JSON.parse(raw) as HitlQuestionnaire;
  } catch {
    window.sessionStorage.removeItem(`hitl:${sessionId}`);
    return null;
  }
};

const writeStoredHitl = (
  sessionId: string,
  questionnaire: HitlQuestionnaire | null,
) => {
  if (typeof window === 'undefined') return;

  const key = `hitl:${sessionId}`;
  if (!questionnaire) {
    window.sessionStorage.removeItem(key);
    return;
  }

  window.sessionStorage.setItem(key, JSON.stringify(questionnaire));
};

type StreamPayload =
  | { eventType: 'SESSION_CREATED'; sessionId: string }
  | { eventType: 'THINK' }
  | {
      eventType: 'THINK_DETAIL';
      payload: {
        phase: string;
        content?: string;
        node?: string;
        traceId?: string;
        status?: 'active' | 'done';
      };
    }
  | { eventType: 'TOKEN'; content: string }
  | { eventType: 'HITL'; payload: HitlQuestionnaire }
  | { eventType: 'DONE' };

// HITL 패널의 구조화 답변. fieldKey → 선택/입력값. 백엔드 `hitl` 쿼리 파라미터
// 계약(StructuredHitlAnswers)과 동일한 모양이다.
export type HitlAnswers = Record<string, { value: string; label: string } | 'skipped'>;

function parseStreamPayload(raw: string): StreamPayload | null {
  if (!raw) return null;

  try {
    return JSON.parse(raw) as StreamPayload;
  } catch {
    return null;
  }
}

export interface ChatThinkPhase {
  id: string;
  phase: string;
  content?: string;
  node?: string;
  traceId?: string;
  status: 'active' | 'done';
  createdAt: string;
}

function mergeMessages(serverMessages: ChatMessage[], localMessages: ChatMessage[]) {
  if (localMessages.length === 0) return serverMessages;

  const merged = [...serverMessages];

  for (const message of localMessages) {
    const exists = merged.some(
      (serverMessage) =>
        serverMessage.role === message.role && serverMessage.content === message.content,
    );
    if (!exists) {
      merged.push(message);
    }
  }

  return merged.sort(
    (left, right) =>
      new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime(),
  );
}

export function useChat(sessionId: string) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [thinkingPhases, setThinkingPhases] = useState<ChatThinkPhase[]>([]);
  const [thinkingAssistantId, setThinkingAssistantId] = useState<string | null>(null);
  // 스트림이 시작되지도 못한 이유(예: 하루 질문 한도 초과)를 사용자에게 보여준다.
  const [streamError, setStreamError] = useState<string | null>(null);
  const [activeHitl, setActiveHitl] = useState<HitlQuestionnaire | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const assistantIdRef = useRef<string | null>(null);
  const optimisticMessagesRef = useRef<ChatMessage[]>([]);
  const pendingOutboundMessageRef = useRef<{ text: string; hitl?: string } | null>(null);
  const isStreamingRef = useRef(false);
  const isLoadingRef = useRef(true);
  const sendMessageRef = useRef<(question: string, hitlJson?: string) => Promise<void> | void>(
    () => undefined,
  );
  const skipNextHitlSyncRef = useRef(true);

  const resetStreamState = useCallback(() => {
    abortRef.current = null;
    assistantIdRef.current = null;
    isStreamingRef.current = false;
    setIsStreaming(false);
    setIsThinking(false);
  }, []);

  const appendThinkPhase = useCallback(
    (payload: {
      phase?: string;
      content?: string;
      node?: string;
      traceId?: string;
      status?: 'active' | 'done';
    }) => {
      const rawPhase = payload.phase?.trim();
      const content = payload.content?.trim();
      const node = payload.node?.trim();
      const status = payload.status ?? 'active';

      setThinkingPhases((prev) => {
        const lastIndex = prev.length - 1;
        const last = lastIndex >= 0 ? prev[lastIndex] : undefined;

        // 서버는 한 단계마다 active 한 번, done 한 번을 보낸다. 전에는 둘을
        // 별개 항목으로 쌓아서 "컨텍스트 로드 / 불러오는 중입니다" 바로 아래에
        // "컨텍스트 로드 / 반영했습니다"가 또 찍혔다. 같은 단계면 한 줄을
        // 제자리에서 갱신한다.
        //
        // 단계명이 없는 진행 메시지도 직전 단계의 내용 갱신으로 본다 —
        // 따로 쌓으면 "생각 중"이라는 의미 없는 줄이 중간중간 끼어든다.
        const updatesLast =
          last && last.status === 'active' && (!rawPhase || last.phase === rawPhase);

        if (updatesLast) {
          const phase = rawPhase ?? last.phase;
          if (last.phase === phase && last.content === content && last.status === status) {
            return prev;
          }
          const next = [...prev];
          next[lastIndex] = {
            ...last,
            phase,
            content: content ?? last.content,
            node: node ?? last.node,
            traceId: payload.traceId ?? last.traceId,
            status,
          };
          return next;
        }

        return [
          ...prev,
          {
            id: crypto.randomUUID(),
            phase: rawPhase || '생각 중',
            content,
            node,
            traceId: payload.traceId,
            status,
            createdAt: new Date().toISOString(),
          },
        ];
      });
    },
    [],
  );

  const finalizeThinking = useCallback(() => {
    setThinkingPhases((prev) =>
      prev.map((phase) =>
        phase.status === 'active' ? { ...phase, status: 'done' } : phase,
      ),
    );
  }, []);

  const closeStream = useCallback(() => {
    abortRef.current?.abort();
    resetStreamState();
  }, [resetStreamState]);

  const appendAssistantChunk = useCallback((chunk: string) => {
    if (!chunk) return;

    setMessages((prev) => {
      if (!assistantIdRef.current) {
        const nextAssistantId = crypto.randomUUID();
        assistantIdRef.current = nextAssistantId;
        setThinkingAssistantId(nextAssistantId);
        return [
          ...prev,
          {
            id: nextAssistantId,
            sessionId,
            role: 'assistant',
            content: chunk,
            createdAt: new Date().toISOString(),
          },
        ];
      }

      const hasAssistant = prev.some((message) => message.id === assistantIdRef.current);
      if (!hasAssistant) {
        return [
          ...prev,
          {
            id: assistantIdRef.current,
            sessionId,
            role: 'assistant',
            content: chunk,
            createdAt: new Date().toISOString(),
          },
        ];
      }

      return prev.map((message) =>
        message.id === assistantIdRef.current
          ? { ...message, content: message.content + chunk }
          : message,
      );
    });
  }, [sessionId]);

  useEffect(() => {
    closeStream();
    isLoadingRef.current = true;
    setIsLoading(true);
    setThinkingPhases([]);
    setThinkingAssistantId(null);
    skipNextHitlSyncRef.current = true;
    setActiveHitl(readStoredHitl(sessionId));
    optimisticMessagesRef.current = [];
    pendingOutboundMessageRef.current = null;

    api<ChatMessage[]>(`/chat/sessions/${sessionId}/messages`)
      .then((serverMessages) =>
        setMessages(mergeMessages(serverMessages, optimisticMessagesRef.current)),
      )
      .catch(() => setMessages([]))
      .finally(() => {
        isLoadingRef.current = false;
        setIsLoading(false);
      });
  }, [closeStream, sessionId]);

  useEffect(() => {
    if (skipNextHitlSyncRef.current) {
      skipNextHitlSyncRef.current = false;
      return;
    }
    writeStoredHitl(sessionId, activeHitl);
  }, [activeHitl, sessionId]);

  const flushPendingOutboundMessage = useCallback(() => {
    const pending = pendingOutboundMessageRef.current;
    if (!pending?.text.trim()) return;

    pendingOutboundMessageRef.current = null;
    queueMicrotask(() => {
      void sendMessageRef.current(pending.text.trim(), pending.hitl);
    });
  }, []);

  useEffect(() => {
    void api(`/chat/sessions/${sessionId}/open`, { method: 'POST' }).catch(() => undefined);

    const onCloseRequested = (event: Event) => {
      const requestedSessionId = (event as CustomEvent<string>).detail;
      if (requestedSessionId !== sessionId) return;
      closeStream();
    };

    window.addEventListener(CHAT_SESSION_CLOSE_REQUESTED, onCloseRequested);

    return () => {
      window.removeEventListener(CHAT_SESSION_CLOSE_REQUESTED, onCloseRequested);
      closeStream();
      void api(`/chat/sessions/${sessionId}/close`, { method: 'POST' }).catch(() => undefined);
    };
  }, [closeStream, sessionId]);

  const sendMessage = useCallback(
    async (question: string, hitlJson?: string) => {
      const trimmed = question.trim();
      if (!trimmed || isLoadingRef.current) return;

      if (isStreamingRef.current) {
        pendingOutboundMessageRef.current = { text: trimmed, hitl: hitlJson };
        return;
      }

      closeStream();

      const userMsg: ChatMessage = {
        id: crypto.randomUUID(),
        sessionId,
        role: 'user',
        content: trimmed,
        createdAt: new Date().toISOString(),
      };

      optimisticMessagesRef.current = [...optimisticMessagesRef.current, userMsg];
      setMessages((prev) => [...prev, userMsg]);
      setStreamError(null);
      setThinkingPhases([
        {
          id: crypto.randomUUID(),
          phase: '질문 분석',
          content: '질문을 읽고 적절한 검색 경로를 준비하는 중입니다.',
          node: 'question',
          status: 'active',
          createdAt: new Date().toISOString(),
        },
      ]);
      setThinkingAssistantId(null);
      setActiveHitl(null);
      isStreamingRef.current = true;
      setIsStreaming(true);
      setIsThinking(true);
      emitChatSessionsUpdated();

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const hitlParam = hitlJson ? `&hitl=${encodeURIComponent(hitlJson)}` : '';
        const response = await fetchWithAuth(
          `${API_BASE}/api/v1/rag/stream?sessionId=${encodeURIComponent(sessionId)}&q=${encodeURIComponent(trimmed)}${hitlParam}`,
          {
            method: 'GET',
            signal: controller.signal,
            cache: 'no-store',
          },
        );

        if (response.status === 429) {
          // 한도 초과는 장애가 아니라 정상 응답이다. 조용히 삼키면 사용자는
          // 전송이 먹통이 된 걸로 본다 — 서버가 준 문구를 그대로 띄운다.
          const body = (await response.json().catch(() => null)) as
            | { message?: string }
            | null;
          setStreamError(
            body?.message ?? '오늘 질문 한도를 모두 쓰셨어요. 자정이 지나면 다시 질문할 수 있어요.',
          );
          finalizeThinking();
          resetStreamState();
          return;
        }

        if (!response.ok || !response.body) {
          throw new Error(`stream_failed_${response.status}`);
        }

        let doneSeen = false;
        const decoder = new TextDecoder();
        const parser = createParser((event) => {
          if (event.type !== 'event') return;

          handleStreamEvent(event, {
            appendAssistantChunk,
            onSessionCreated: () => {
              emitChatSessionsUpdated();
            },
            finish: () => {
              doneSeen = true;
              finalizeThinking();
              resetStreamState();
              emitChatSessionsUpdated();
              flushPendingOutboundMessage();
            },
            think: (payload) => {
              setIsThinking(true);
              appendThinkPhase(payload ?? { phase: '생각 중', content: '답변을 준비하는 중입니다.' });
            },
            token: (content) => {
              setIsThinking(false);
              appendAssistantChunk(content);
            },
            hitl: (payload) => {
              setActiveHitl(payload);
            },
          });
        });

        const reader = response.body.getReader();

        while (!doneSeen) {
          const { value, done } = await reader.read();
          if (done) break;
          parser.feed(decoder.decode(value, { stream: true }));
        }

        if (!controller.signal.aborted) {
          finalizeThinking();
          resetStreamState();
          emitChatSessionsUpdated();
          flushPendingOutboundMessage();
        }
      } catch {
        if (!controller.signal.aborted) {
          finalizeThinking();
          closeStream();
          emitChatSessionsUpdated();
        }
      }
    },
    [
      appendAssistantChunk,
      appendThinkPhase,
      closeStream,
      finalizeThinking,
      flushPendingOutboundMessage,
      resetStreamState,
      sessionId,
    ],
  );

  useEffect(() => {
    sendMessageRef.current = sendMessage;
  }, [sendMessage]);

  const dismissHitl = useCallback(() => {
    setActiveHitl(null);
  }, []);

  const submitHitlResponse = useCallback((question: string, answers?: HitlAnswers) => {
    const trimmed = question.trim();
    if (!trimmed) return;

    // 구조화 답변을 함께 실어 백엔드가 문형 역파싱 없이 결정적으로 재개하게 한다.
    const hitlJson =
      answers && Object.keys(answers).length > 0 ? JSON.stringify(answers) : undefined;

    setActiveHitl(null);

    if (isStreamingRef.current) {
      pendingOutboundMessageRef.current = { text: trimmed, hitl: hitlJson };
      return;
    }

    void sendMessageRef.current(trimmed, hitlJson);
  }, []);

  return {
    messages,
    isStreaming,
    isThinking,
    isLoading,
    thinkingPhases,
    thinkingAssistantId,
    streamError,
    activeHitl,
    dismissHitl,
    submitHitlResponse,
    sendMessage,
  };
}

function handleStreamEvent(
  event: ParsedEvent,
  callbacks: {
    onSessionCreated: (sessionId: string) => void;
    think: (payload?: {
      phase?: string;
      content?: string;
      node?: string;
      traceId?: string;
      status?: 'active' | 'done';
    }) => void;
    token: (content: string) => void;
    hitl: (payload: HitlQuestionnaire) => void;
    finish: () => void;
    appendAssistantChunk: (chunk: string) => void;
  },
) {
  const payload = parseStreamPayload(event.data);
  if (!payload) return;

  if (payload.eventType === 'SESSION_CREATED') {
    callbacks.onSessionCreated(payload.sessionId);
    return;
  }

  if (payload.eventType === 'THINK') {
    callbacks.think({ phase: '생각 중', content: '질문을 처리하는 중입니다.' });
    return;
  }

  if (payload.eventType === 'THINK_DETAIL') {
    callbacks.think(payload.payload);
    return;
  }

  if (payload.eventType === 'HITL') {
    callbacks.hitl(payload.payload);
    return;
  }

  if (payload.eventType === 'TOKEN') {
    // TOKEN은 순수 답변 텍스트만 싣는다. 생각 과정은 THINK_DETAIL 전용 채널
    // (JSON-in-TOKEN 레거시 분기는 백엔드 emitter가 없어 제거됨).
    callbacks.token(payload.content);
    return;
  }

  if (payload.eventType === 'DONE') {
    callbacks.finish();
  }
}
