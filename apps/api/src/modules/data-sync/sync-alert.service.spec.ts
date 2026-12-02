import { describe, expect, it } from '@jest/globals';
import type { Repository } from 'typeorm';
import { SyncAlertService, type SyncFailure } from './sync-alert.service';
import type { Notification } from '../notifications/entities/notification.entity';
import type { User } from '../users/entities/user.entity';
import type { WebPushService } from '../notifications/web-push.service';

type InsertedRow = Partial<Notification>;

/**
 * 리포지토리 3개와 푸시 서비스를 스텁으로 대체한다. 여기서 검증하려는 건
 * "실패가 관리자에게 전달되는가"와 "알림 실패가 동기화를 깨뜨리지 않는가"다.
 */
function harness(options: {
  admins?: Array<{ id: string }>;
  /** insert가 실제로 꽂은 행 수. dedupeKey 충돌이면 0이 된다. */
  insertedCount?: number;
  usersThrow?: boolean;
}) {
  const admins = options.admins ?? [{ id: 'admin-1' }];
  const insertedCount = options.insertedCount ?? admins.length;
  const inserted: InsertedRow[] = [];
  const pushes: Array<{ userId: string; title: string; body: string; url?: string; tag?: string }> =
    [];

  const notifications = {
    create: (row: InsertedRow) => row,
    createQueryBuilder: () => ({
      insert: () => ({
        values: (rows: InsertedRow[]) => {
          inserted.push(...rows);
          return {
            orIgnore: () => ({
              execute: () =>
                Promise.resolve({
                  identifiers: rows
                    .slice(0, insertedCount)
                    .map((_, index) => ({ id: `n-${index}` })),
                }),
            }),
          };
        },
      }),
    }),
  } as unknown as Repository<Notification>;

  const users = {
    find: () => {
      if (options.usersThrow) return Promise.reject(new Error('DB 연결 끊김'));
      return Promise.resolve(admins);
    },
  } as unknown as Repository<User>;

  const webPush = {
    sendToUser: (userId: string, payload: { title: string; body: string; url?: string; tag?: string }) => {
      pushes.push({ userId, ...payload });
      return Promise.resolve(1);
    },
  } as unknown as WebPushService;

  return { service: new SyncAlertService(notifications, users, webPush), inserted, pushes };
}

const FAILURES: SyncFailure[] = [
  { key: 'facility', name: '사회복지시설', reason: '❌ 사회복지시설: 한 건도 받지 못했습니다' },
  { key: 'gov24', name: '보조금24 공공서비스', reason: '❌ 보조금24 공공서비스: exit code 1' },
];

describe('SyncAlertService', () => {
  it('실패가 없으면 아무것도 하지 않는다', async () => {
    const { service, inserted, pushes } = harness({});
    await expect(
      service.alertRunFailure({ runId: 'run-1', trigger: 'CRON', failures: [] }),
    ).resolves.toEqual({ notified: 0 });
    expect(inserted).toEqual([]);
    expect(pushes).toEqual([]);
  });

  it('관리자 전원에게 인앱 알림과 푸시를 보낸다', async () => {
    const { service, inserted, pushes } = harness({
      admins: [{ id: 'admin-1' }, { id: 'admin-2' }],
    });
    const result = await service.alertRunFailure({
      runId: 'run-2',
      trigger: 'CRON',
      failures: FAILURES,
    });

    expect(result).toEqual({ notified: 2 });
    expect(inserted).toHaveLength(2);
    expect(inserted.map((row) => row.dedupeKey)).toEqual([
      'sync_failure:run-2:admin-1',
      'sync_failure:run-2:admin-2',
    ]);
    expect(inserted[0].type).toBe('sync_failure');
    expect(inserted[0].title).toBe('데이터 동기화 실패 — 2개 시드');
    // 본문에 실패 사유가 그대로 들어가야 운영자가 psql 없이 원인을 안다.
    expect(inserted[0].body).toContain('야간 자동 동기화에서 2건이 실패했습니다.');
    expect(inserted[0].body).toContain('• ❌ 사회복지시설: 한 건도 받지 못했습니다');
    expect(inserted[0].body).toContain('• ❌ 보조금24 공공서비스: exit code 1');

    expect(pushes.map((push) => push.userId)).toEqual(['admin-1', 'admin-2']);
    expect(pushes[0].url).toBe('/admin');
    expect(pushes[0].tag).toBe('sync_failure:run-2');
  });

  it('수동 실행은 본문 문구가 다르다', async () => {
    const { service, inserted } = harness({});
    await service.alertRunFailure({ runId: 'run-3', trigger: 'MANUAL', failures: FAILURES });
    expect(inserted[0].body).toContain('수동 동기화에서 2건이 실패했습니다.');
  });

  it('관리자가 없으면 발송하지 않는다', async () => {
    const { service, inserted, pushes } = harness({ admins: [] });
    await expect(
      service.alertRunFailure({ runId: 'run-4', trigger: 'CRON', failures: FAILURES }),
    ).resolves.toEqual({ notified: 0 });
    expect(inserted).toEqual([]);
    expect(pushes).toEqual([]);
  });

  it('같은 run을 이미 알렸으면 푸시를 재발송하지 않는다', async () => {
    const { service, pushes } = harness({ insertedCount: 0 });
    await expect(
      service.alertRunFailure({ runId: 'run-5', trigger: 'CRON', failures: FAILURES }),
    ).resolves.toEqual({ notified: 0 });
    expect(pushes).toEqual([]);
  });

  it('알림 경로가 터져도 던지지 않는다 — 동기화 결과 기록이 날아가면 안 된다', async () => {
    const { service } = harness({ usersThrow: true });
    await expect(
      service.alertRunFailure({ runId: 'run-6', trigger: 'CRON', failures: FAILURES }),
    ).resolves.toEqual({ notified: 0 });
  });
});
