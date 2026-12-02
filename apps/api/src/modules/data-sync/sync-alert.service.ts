import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Notification } from '../notifications/entities/notification.entity';
import { WebPushService } from '../notifications/web-push.service';
import { User } from '../users/entities/user.entity';
import type { DataSyncTrigger } from './entities/data-sync-log.entity';

/** 알림 본문에 넣는 실패 시드 1건. reason은 executeSeed가 만든 summary 그대로다. */
export interface SyncFailure {
  key: string;
  name: string;
  reason: string;
}

const NOTIFICATION_TYPE = 'sync_failure';
/** 푸시 본문이 길어지면 OS가 잘라낸다. 인앱 본문은 전체를 담는다. */
const PUSH_BODY_LIMIT = 180;
const ADMIN_ROLE = 'ADMIN';

/**
 * 야간 동기화 실패를 운영자에게 알린다.
 *
 * 왜 필요한가: 지금까지 실패는 logger.error와 data_sync_logs 행으로만 남았다.
 * 그래서 11-30 야간 실행이 250개 시군구 중 188개에서 멈춘 것을, 이틀 뒤
 * 사람이 psql로 직접 조회해서야 발견했다. 데이터가 조용히 썩는 동안
 * 서비스는 정상으로 보인다 — 알림이 없으면 감시가 없는 것과 같다.
 *
 * 대상은 role='ADMIN' 사용자다. 사용자용 알림 테이블을 쓰지만 type이
 * 'sync_failure'라 마감/매칭 알림과 섞이지 않고, 일반 사용자에게는 가지 않는다.
 *
 * 발송 실패가 동기화를 깨뜨리면 안 된다 — 모든 경로에서 삼키고 로그만 남긴다.
 */
@Injectable()
export class SyncAlertService {
  private readonly logger = new Logger(SyncAlertService.name);

  constructor(
    @InjectRepository(Notification)
    private readonly notifications: Repository<Notification>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly webPush: WebPushService,
  ) {}

  async alertRunFailure(input: {
    runId: string;
    trigger: DataSyncTrigger;
    failures: SyncFailure[];
  }): Promise<{ notified: number }> {
    const { runId, trigger, failures } = input;
    if (failures.length === 0) return { notified: 0 };

    try {
      const admins = await this.users.find({
        where: { role: ADMIN_ROLE },
        select: ['id'],
      });
      if (admins.length === 0) {
        this.logger.warn(
          `동기화 실패 알림 대상 없음 — role='${ADMIN_ROLE}' 사용자가 없습니다 (run ${runId})`,
        );
        return { notified: 0 };
      }

      const title = `데이터 동기화 실패 — ${failures.length}개 시드`;
      const body = [
        `${trigger === 'CRON' ? '야간 자동' : '수동'} 동기화에서 ${failures.length}건이 실패했습니다.`,
        '',
        ...failures.map((failure) => `• ${failure.reason}`),
      ].join('\n');

      // dedupeKey가 유니크 제약이라, 같은 run을 두 번 알리려 해도 한 번만 남는다.
      const rows = admins.map((admin) =>
        this.notifications.create({
          userId: admin.id,
          type: NOTIFICATION_TYPE,
          title,
          body,
          isRead: false,
          dedupeKey: `${NOTIFICATION_TYPE}:${runId}:${admin.id}`,
          sentAt: new Date(),
        }),
      );
      const inserted = await this.notifications
        .createQueryBuilder()
        .insert()
        .values(rows)
        .orIgnore()
        .execute();
      const notified = inserted.identifiers.filter(Boolean).length;

      // 이미 알린 run이면 푸시도 보내지 않는다.
      if (notified === 0) return { notified: 0 };

      const pushBody =
        body.length > PUSH_BODY_LIMIT ? `${body.slice(0, PUSH_BODY_LIMIT - 1)}…` : body;
      await Promise.all(
        admins.map((admin) =>
          this.webPush
            .sendToUser(admin.id, {
              title,
              body: pushBody,
              // 동기화 현황판은 /admin 페이지 안에 있다 (별도 /admin/sync 라우트는 없다)
              url: '/admin',
              tag: `${NOTIFICATION_TYPE}:${runId}`,
            })
            .catch((error) => {
              this.logger.warn(`동기화 실패 푸시 발송 실패: ${(error as Error).message}`);
              return 0;
            }),
        ),
      );

      this.logger.log(`동기화 실패 알림 발송 — 관리자 ${notified}명 (run ${runId})`);
      return { notified };
    } catch (error) {
      // 알림은 부가 기능이다. 여기서 던지면 동기화 결과 기록까지 날아간다.
      this.logger.error(`동기화 실패 알림 처리 실패: ${(error as Error).message}`);
      return { notified: 0 };
    }
  }
}
