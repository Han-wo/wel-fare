import { describe, expect, it, jest } from '@jest/globals';
import type { ConfigService } from '@nestjs/config';
import type { EntityManager, Repository } from 'typeorm';
import { DataSyncService } from './data-sync.service';
import type { DataSyncLog } from './entities/data-sync-log.entity';
import type { SyncAlertService } from './sync-alert.service';

/**
 * 동기화 시작은 "진행 중이면 물러난다"가 원자적이어야 한다.
 * 실측(12-13 16:09:22): runId가 다른 CRON 실행 두 개가 같은 초에 등록돼
 * 7개 시드가 중복으로 돌았다. 공공데이터는 일일 호출 한도가 있어서
 * 중복 실행은 그날 치 쿼터를 두 배로 태운다.
 */
function createService(options: { lockAcquired: boolean; activeRunId: string | null }) {
  const saved: unknown[][] = [];

  const txManager = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('pg_try_advisory_xact_lock')) return [{ locked: options.lockAcquired }];
      if (sql.includes('FROM data_sync_logs')) {
        return options.activeRunId ? [{ runId: options.activeRunId }] : [];
      }
      return [];
    }),
    getRepository: () => ({
      create: (row: unknown) => row,
      save: async (rows: unknown[]) => {
        saved.push(rows);
        return rows;
      },
    }),
  } as unknown as EntityManager;

  const logRepo = {
    manager: {
      transaction: jest.fn(async (cb: (m: EntityManager) => Promise<unknown>) => cb(txManager)),
    },
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    create: jest.fn((row: unknown) => row),
    save: jest.fn(async (rows: unknown) => rows),
    query: jest.fn(async () => []),
  } as unknown as Repository<DataSyncLog>;

  const config = {
    get: (_key: string, fallback?: unknown) => fallback,
    getOrThrow: () => 'test-password',
  } as unknown as ConfigService;

  const service = new DataSyncService(config, logRepo, {
    alertRunFailure: jest.fn(),
  } as unknown as SyncAlertService);

  // 실제 시드를 띄우지 않는다.
  const executeRun = jest.fn(async () => undefined);
  (service as unknown as { executeRun: unknown }).executeRun = executeRun;

  return { service, saved, executeRun, logRepo, txManager };
}

describe('동기화 동시 실행 가드', () => {
  it('진행 중인 실행이 있으면 시작하지 않고 그 runId를 돌려준다', async () => {
    const { service, saved, executeRun } = createService({
      lockAcquired: true,
      activeRunId: 'run-진행중',
    });

    const result = await service.startSync('CRON');

    expect(result.success).toBe(false);
    expect(result.runId).toBe('run-진행중');
    expect(saved).toHaveLength(0);
    expect(executeRun).not.toHaveBeenCalled();
  });

  it('락을 못 잡으면 — 다른 호출이 바로 지금 등록 중이면 — 기다리지 않고 물러난다', async () => {
    const { service, saved, executeRun } = createService({
      lockAcquired: false,
      activeRunId: null,
    });

    const result = await service.startSync('CRON');

    expect(result.success).toBe(false);
    expect(saved).toHaveLength(0);
    expect(executeRun).not.toHaveBeenCalled();
  });

  it('비어 있으면 등록하고 실행을 띄운다', async () => {
    const { service, saved, executeRun } = createService({
      lockAcquired: true,
      activeRunId: null,
    });

    const result = await service.startSync('CRON');

    expect(result.success).toBe(true);
    expect(result.runId).toBeTruthy();
    expect(saved).toHaveLength(1);
    expect(executeRun).toHaveBeenCalledTimes(1);
  });

  it('확인과 등록이 같은 트랜잭션 안에서 일어난다', async () => {
    const { service, logRepo, txManager } = createService({
      lockAcquired: true,
      activeRunId: null,
    });

    await service.startSync('CRON');

    expect(logRepo.manager.transaction).toHaveBeenCalledTimes(1);
    const queryMock = txManager.query as unknown as { mock: { calls: unknown[][] } };
    const sqls = queryMock.mock.calls.map((call) => String(call[0]));
    expect(sqls[0]).toContain('pg_try_advisory_xact_lock');
    expect(sqls.some((sql) => sql.includes('FROM data_sync_logs'))).toBe(true);
  });

  it('단일 시드 실행도 같은 가드를 지난다', async () => {
    const { service, saved } = createService({ lockAcquired: true, activeRunId: 'run-진행중' });

    const result = await service.startSeed('welfare');

    expect(result.success).toBe(false);
    expect(result.runId).toBe('run-진행중');
    expect(saved).toHaveLength(0);
  });

  it('알 수 없는 시드는 락을 잡기도 전에 거절한다', async () => {
    const { service, logRepo } = createService({ lockAcquired: true, activeRunId: null });

    const result = await service.startSeed('없는시드');

    expect(result.success).toBe(false);
    expect(logRepo.manager.transaction).not.toHaveBeenCalled();
  });
});
