import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ChatMessage } from '../chat/entities/chat-message.entity';
import { User } from '../users/entities/user.entity';

/**
 * 계정별 하루 질문 수 상한.
 *
 * 왜 두나: 질문 한 번에 Anthropic·Voyage 호출이 붙는다. 공개 주소로
 * 열어 둔 서비스라 상한이 없으면 한 사람이 청구서를 통째로 키울 수 있다.
 * 사용량이 아니라 "사람 수 × 하루치"로 비용을 묶는 게 목적이다.
 *
 * 세는 단위는 저장된 사용자 메시지다. 스트림 호출 횟수가 아니라 실제로
 * 남은 질문을 세므로, 네트워크가 끊겨 재시도한 경우가 두 번으로 잡히지 않는다.
 *
 * HITL 이어받기(hitl 파라미터가 붙은 호출)는 세지 않는다 — 같은 질문의
 * 연장이고, 되물어 놓고 답을 받으면 한도를 깎는 건 앞뒤가 안 맞는다.
 */
@Injectable()
export class ChatQuotaService {
  private readonly logger = new Logger(ChatQuotaService.name);

  /** 0 이하이면 제한을 걸지 않는다(로컬 개발용 탈출구). */
  private readonly dailyLimit = Number(process.env.CHAT_DAILY_QUESTION_LIMIT ?? 10);

  constructor(
    @InjectRepository(ChatMessage)
    private readonly messageRepo: Repository<ChatMessage>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {}

  async assertCanAsk(userId: string): Promise<void> {
    if (!Number.isFinite(this.dailyLimit) || this.dailyLimit <= 0) return;

    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: { id: true, role: true },
    });
    // 관리자는 제한하지 않는다. 운영 중 점검과 시연이 막히면 안 된다.
    if (user?.role === 'ADMIN') return;

    const used = await this.countTodayQuestions(userId);
    if (used < this.dailyLimit) return;

    this.logger.warn(`질문 한도 초과 — user=${userId} ${used}/${this.dailyLimit}`);
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'daily_question_limit',
        limit: this.dailyLimit,
        used,
        message: `오늘 질문 한도(${this.dailyLimit}개)를 모두 쓰셨어요. 자정이 지나면 다시 질문할 수 있어요.`,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * 한국 시간 자정을 기준으로 센다. 서버 타임존이 UTC라 날짜 경계를
   * 그대로 쓰면 한국 사용자에게는 오전 9시에 한도가 풀린다.
   */
  private async countTodayQuestions(userId: string): Promise<number> {
    const row = await this.messageRepo
      .createQueryBuilder('m')
      .innerJoin('chat_sessions', 's', 's.id = m.session_id')
      .select('COUNT(*)', 'count')
      .where('s."userId" = :userId', { userId })
      .andWhere("m.role = 'user'")
      .andWhere(
        `m."createdAt" >= date_trunc('day', now() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul'`,
      )
      .getRawOne<{ count: string }>();
    return Number(row?.count ?? 0);
  }
}
