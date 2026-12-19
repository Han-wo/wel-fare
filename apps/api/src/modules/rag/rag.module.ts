import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import neo4j from 'neo4j-driver';
import { MemorySaver } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { RagController } from './rag.controller';
import { RagTraceAdminController } from './rag-trace.admin.controller';
import { RagService } from './rag.service';
import { RagOrchestratorService } from './rag-orchestrator.service';
import { RagTraceService } from './rag-trace.service';
import { TraceFacade } from './trace-facade.service';
import { RetrieverServices } from './retriever-services.service';
import { QueryAnalysisService } from './query-analysis.service';
import { StreamingService } from './streaming.service';
import { VectorRetrievalService } from './vector-retrieval.service';
import { PolicyGraphService } from './policy-graph.service';
import { HousingGraphService } from './housing-graph.service';
import { SuggestionService } from './suggestion.service';
import { HitlSuggestionService } from './hitl-suggestion.service';
import { NEO4J_DRIVER, RAG_CHECKPOINTER } from './rag.tokens';
import { RagAnswerStreamService } from './rag-answer-stream.service';
import { RagThinkingStreamService } from './rag-thinking-stream.service';
import { UserProfile } from '../profile/entities/user-profile.entity';
import { Policy } from '../policies/entities/policy.entity';
import { ChatMessage } from '../chat/entities/chat-message.entity';
import { User } from '../users/entities/user.entity';
import { ChatQuotaService } from './chat-quota.service';
import { ChatSession } from '../chat/entities/chat-session.entity';
import { ChatModule } from '../chat/chat.module';
import { ProfileModule } from '../profile/profile.module';
import { RagTrace } from './entities/rag-trace.entity';
import { DataSyncLog } from '../data-sync/entities/data-sync-log.entity';
import { RagCacheService } from './rag-cache.service';
import { ROUTE_FALLBACK_CLASSIFIER } from './route-fallback';
import { RouteLlmFallbackService } from './route-llm-fallback.service';
import { QuestionCondenserService } from './question-condenser.service';
import { RerankerService } from './reranker.service';
import { POLICY_NAME_INDEX } from './policy-name-index';
import { PolicyNameIndexService } from './policy-name-index.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([UserProfile, Policy, ChatMessage, ChatSession, RagTrace, DataSyncLog, User]),
    ConfigModule,
    ChatModule,
    ProfileModule,
  ],
  controllers: [RagController, RagTraceAdminController],
  providers: [
    ChatQuotaService,
    {
      provide: NEO4J_DRIVER,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        neo4j.driver(
          config.get('NEO4J_URI', 'bolt://localhost:7687'),
          neo4j.auth.basic(
            config.get('NEO4J_USERNAME', 'neo4j'),
            config.getOrThrow<string>('NEO4J_PASSWORD'),
          ),
        ),
    },
    {
      // HITL interrupt 중단-재개용 체크포인터. 클래리피케이션 질문을 던진 그래프가
      // 멈춘 지점부터 다음 HTTP 요청(프로세스 재시작 이후 포함)에서 이어지도록
      // Postgres에 체크포인트를 저장한다. DATABASE_URL이 없는 환경(단위 테스트 등)은
      // 인메모리로 동작한다.
      provide: RAG_CHECKPOINTER,
      inject: [ConfigService],
      useFactory: async (config: ConfigService) => {
        const url = config.get<string>('DATABASE_URL');
        if (!url) return new MemorySaver();
        const saver = PostgresSaver.fromConnString(url);
        await saver.setup();
        return saver;
      },
    },
    {
      // 라우팅 LLM 폴백. off이거나 OpenAI 키가 없으면 null → 정규식 단독 동작.
      provide: ROUTE_FALLBACK_CLASSIFIER,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const enabled = config.get('RAG_ROUTE_LLM_FALLBACK', 'on') !== 'off';
        return enabled && config.get('OPENAI_API_KEY') ? new RouteLlmFallbackService() : null;
      },
    },
    PolicyNameIndexService,
    {
      // 신뢰도 게이트가 하드코딩 30개를 넘어 코퍼스 전체 정책명을 지목 신호로
      // 쓰게 한다. QueryAnalysisService가 @Optional로 받으므로 단위 테스트는
      // 이 provider 없이도 기존처럼 동작한다.
      provide: POLICY_NAME_INDEX,
      useExisting: PolicyNameIndexService,
    },
    RagService,
    RagOrchestratorService,
    RagTraceService,
    TraceFacade,
    RetrieverServices,
    QueryAnalysisService,
    StreamingService,
    RagThinkingStreamService,
    RagAnswerStreamService,
    RagCacheService,
    RerankerService,
    VectorRetrievalService,
    PolicyGraphService,
    HousingGraphService,
    SuggestionService,
    HitlSuggestionService,
    QuestionCondenserService,
  ],
})
export class RagModule {}
