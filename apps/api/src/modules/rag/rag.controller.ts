import { Controller, Get, Query, UseGuards, Request, Sse } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { Observable } from 'rxjs';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RagService, RagStreamEvent } from './rag.service';
import { ChatQuotaService } from './chat-quota.service';
import type { RagThinkPayload } from './thinking.types';
import type { HitlQuestionnaire } from './hitl.types';

interface MessageEvent {
  data: string;
}

type StreamPayload =
  | { eventType: 'SESSION_CREATED'; sessionId: string }
  | { eventType: 'THINK' }
  | { eventType: 'THINK_DETAIL'; payload: RagThinkPayload }
  | { eventType: 'TOKEN'; content: string }
  | { eventType: 'HITL'; payload: HitlQuestionnaire }
  | { eventType: 'DONE' };

function toStreamPayload(event: RagStreamEvent): StreamPayload {
  if (event.type === 'session_created') {
    return { eventType: 'SESSION_CREATED', sessionId: event.data };
  }

  if (event.type === 'think') {
    return { eventType: 'THINK' };
  }

  if (event.type === 'think_detail') {
    return { eventType: 'THINK_DETAIL', payload: event.data };
  }

  if (event.type === 'text') {
    return { eventType: 'TOKEN', content: event.data };
  }

  if (event.type === 'hitl') {
    return { eventType: 'HITL', payload: event.data };
  }

  return { eventType: 'DONE' };
}

@ApiTags('RAG')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('rag')
export class RagController {
  constructor(
    private readonly ragService: RagService,
    private readonly chatQuota: ChatQuotaService,
  ) {}

  @Get('suggestions')
  @ApiOperation({ summary: '유저 프로필 기반 추천 질문 (Neo4j + Qdrant, AI 없음)' })
  getSuggestions(@Request() req: { user: { id: string } }) {
    return this.ragService.getSuggestions(req.user.id);
  }

  @Sse('stream')
  @ApiOperation({ summary: 'AI 맞춤 복지 답변 스트리밍 (SSE)' })
  async streamChat(
    @Request() req: { user: { id: string } },
    @Query('sessionId') sessionId: string,
    @Query('q') question: string,
    @Query('hitl') hitlAnswers?: string,
  ): Promise<Observable<MessageEvent>> {
    // HITL 이어받기는 같은 질문의 연장이라 한도를 깎지 않는다.
    // 스트림을 열기 전에 막아야 429가 평범한 HTTP 오류로 나가고,
    // SSE가 시작된 뒤에 끊는 것보다 클라이언트가 다루기 쉽다.
    if (!hitlAnswers) {
      await this.chatQuota.assertCanAsk(req.user.id);
    }
    const generator = this.ragService.streamAnswer(req.user.id, sessionId, question, hitlAnswers);
    return new Observable((subscriber) => {
      (async () => {
        for await (const event of generator) {
          subscriber.next({ data: JSON.stringify(toStreamPayload(event)) });
        }
        subscriber.complete();
      })().catch((err) => subscriber.error(err));
    });
  }
}
