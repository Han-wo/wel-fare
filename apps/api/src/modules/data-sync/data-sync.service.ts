import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { spawn } from 'child_process';
import { QdrantClient } from '@qdrant/js-client-rest';
import neo4j from 'neo4j-driver';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, type EntityManager } from 'typeorm';
import {
  DataSyncLog,
  type DataSyncStatus,
  type DataSyncTrigger,
} from './entities/data-sync-log.entity';
import { SyncAlertService, type SyncFailure } from './sync-alert.service';

const SYNC_SEEDS = [
  { key: 'welfare', name: '중앙부처 복지서비스', script: 'welfare-api.seed.ts' },
  { key: 'local-welfare', name: '지자체 복지서비스', script: 'local-welfare.seed.ts' },
  { key: 'gov24', name: '보조금24 공공서비스', script: 'gov24.seed.ts' },
  { key: 'static-docs', name: '정적 제도 문서', script: 'static-docs.seed.ts' },
  { key: 'youth-policy', name: '청년정책', script: 'youth-policy.seed.ts' },
  { key: 'rental-housing', name: '공공임대주택 단지', script: 'rental-housing.seed.ts' },
  { key: 'facility', name: '사회복지시설', script: 'welfare-facility.seed.ts' },
  { key: 'housing-announcement', name: '공공주택 모집공고', script: 'housing-announcement.seed.ts' },
  { key: 'lh-notice', name: 'LH 분양임대공고', script: 'lh-notice.seed.ts' },
  { key: 'applyhome', name: '청약홈 분양정보', script: 'applyhome.seed.ts' },
  { key: 'applyhome-cmpet', name: '청약 경쟁률', script: 'applyhome-cmpet.seed.ts' },
  { key: 'applyhome-stat', name: '청약 통계', script: 'applyhome-stat.seed.ts' },
] as const;

/**
 * 에러 요약에서 걸러낼 "객체 덤프" 줄. 값이 함수·객체 참조이거나 닫는 괄호뿐인
 * 줄은 원인을 담고 있지 않다. 이게 없으면 axios 설정 덤프의 속성 줄이 선택된다.
 */
const DUMP_NOISE =
  /^(?:[\w$]+|\[?Symbol\([^)]*\)\]?|'[^']*'):\s*(?:\[(?:Function|Object|Array|Getter|Setter|Circular)|undefined|null|\{\}|\[\]|true|false|\d+)\s*,?$|^[[\]{}(),]+$/;

/**
 * 진짜 원인일 가능성이 높은 순서. 앞에서 걸리면 거기서 멈춘다.
 * 바깥 에러("중앙부처 복지서비스 수집 실패")보다 뿌리 원인("ENOTFOUND
 * apis.data.go.kr")이 먼저다 — 어느 시드가 죽었는지는 seedName에 이미 있고,
 * 운영자가 알림을 보고 판단해야 하는 건 "왜"다.
 */
const ERROR_SUMMARY_PATTERNS: readonly RegExp[] = [
  // 1) 뿌리 원인 (cause: Error: ...)
  /^cause:\s*(?:[A-Z]\w*)?Error:\s+\S/i,
  // 2) 네트워크·DNS 계열 코드
  /\b(?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|EPIPE|ERR_[A-Z_]+)\b/,
  // 3) 키·권한·환경변수
  /(authenticationerror|incorrect api key|invalid_api_key|SERVICE_KEY_IS_NOT_REGISTERED|SERVICE_ACCESS_DENIED|missing required environment variable|가 없습니다)/i,
  // 4) 호출 한도
  /(LIMITED_NUMBER_OF_SERVICE_REQUESTS|요청 제한|일일 (?:호출 )?한도)/i,
  // 5) 던져진 에러의 메시지
  /(?:^|\b)(?:[A-Z]\w*)?Error:\s+\S/,
  // 6) 그 외 실패 표현
  /(command failed|exception|실패)/i,
];

/**
 * 동기화 시작 구간을 감싸는 Postgres advisory lock 키.
 * 트랜잭션 스코프(pg_try_advisory_xact_lock)라 커밋·롤백 시 자동 해제된다 —
 * 세션 스코프를 쓰면 TypeORM 풀이 커넥션을 돌려쓰는 탓에 해제 주체를 잃는다.
 */
const SYNC_CLAIM_LOCK_KEY = 831_4477;

const STALE_RUN_THRESHOLD_MS = 30 * 60 * 1000; // 30분 무응답 시 stale 처리
const HEARTBEAT_INTERVAL_MS = 30 * 1000; // 자식 동작 중 30초마다 updatedAt 갱신

type SyncSeedConfig = (typeof SYNC_SEEDS)[number];
type SeedExecutionResult = {
  success: boolean;
  summary: string;
  stdout: string;
  stderr: string;
  vectorCount: number | null;
  graphCount: number | null;
  skippedCount: number | null;
};

type SeedProgressSnapshot = {
  phase?: string | null;
  itemTotal?: number | null;
  fetchCurrent?: number | null;
  fetchTotal?: number | null;
  processCurrent?: number | null;
  processTotal?: number | null;
  vectorCurrent?: number | null;
  vectorTotal?: number | null;
  graphCurrent?: number | null;
  graphTotal?: number | null;
  skippedCount?: number | null;
};

type SyncStartResult = {
  success: boolean;
  message: string;
  runId: string | null;
};

type SyncRunSeedProgress = {
  id: string;
  runId: string;
  seedKey: string;
  seedName: string;
  script: string;
  orderIndex: number;
  trigger: DataSyncTrigger;
  status: DataSyncStatus;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
  summary: string | null;
  phase: string | null;
  itemTotal: number | null;
  fetchCurrent: number | null;
  fetchTotal: number | null;
  processCurrent: number | null;
  processTotal: number | null;
  vectorCurrent: number | null;
  vectorTotal: number | null;
  graphCurrent: number | null;
  graphTotal: number | null;
  vectorCount: number | null;
  graphCount: number | null;
  skippedCount: number | null;
  stdout: string | null;
  stderr: string | null;
  progressPercent: number;
  progressLabel: string;
};

type SyncRunAggregate = {
  runId: string;
  startedAt: Date;
  finishedAt: Date | null;
  isActive: boolean;
  hasFailure: boolean;
  totalSeeds: number;
  completedSeeds: number;
  message: string | null;
};

export type SyncSourceStatus = {
  id: string;
  runId: string;
  seedKey: string;
  seedName: string;
  script: string;
  trigger: DataSyncTrigger;
  status: DataSyncStatus;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
  summary: string | null;
  phase: string | null;
  vectorCount: number | null;
  graphCount: number | null;
  skippedCount: number | null;
};

export type DataFreshnessSnapshot = {
  seedKey: string;
  seedName: string;
  storage: 'postgres' | 'neo4j' | 'qdrant';
  actualUpdatedAt: Date | null;
  latestDataDate: string | null;
  recordCount: number | null;
  lastSuccessSyncAt: Date | null;
  lastRunStatus: DataSyncStatus | null;
  freshness: 'fresh' | 'warning' | 'stale' | 'missing';
  usesLogFallback: boolean;
  note: string | null;
};

type ActualFreshnessRow = {
  seedKey: string;
  storage: 'postgres' | 'neo4j' | 'qdrant';
  actualUpdatedAt: Date | null;
  latestDataDate: string | null;
  recordCount: number | null;
};

@Injectable()
export class DataSyncService {
  private readonly logger = new Logger(DataSyncService.name);
  private isSyncing = false;
  private currentRunId: string | null = null;

  private readonly qdrant: QdrantClient;
  private readonly neo4jDriver: ReturnType<typeof neo4j.driver>;
  private readonly collection: string;
  private readonly appDir: string;
  private readonly seedDir: string;
  /**
   * 시드를 무엇으로 띄울지. 개발은 src의 .ts를 ts-node로, 프로덕션은 컴파일된
   * dist의 .js를 node로 돌린다 — 프로덕션 이미지에는 src도 pnpm도 ts-node도 없다.
   */
  private readonly seedRuntime: 'ts-node' | 'dist';

  constructor(
    private readonly config: ConfigService,
    @InjectRepository(DataSyncLog)
    private readonly logRepo: Repository<DataSyncLog>,
    private readonly syncAlert: SyncAlertService,
  ) {
    this.qdrant = new QdrantClient({
      url: config.get('QDRANT_URL', 'http://localhost:6333'),
      apiKey: config.get('QDRANT_API_KEY'),
    });
    this.neo4jDriver = neo4j.driver(
      config.get('NEO4J_URI', 'bolt://localhost:7687'),
      neo4j.auth.basic(
        config.get('NEO4J_USERNAME', 'neo4j'),
        config.getOrThrow<string>('NEO4J_PASSWORD'),
      ),
    );
    this.collection = config.get('QDRANT_COLLECTION', 'welfare_policies');

    // 시드 위치·실행기는 실행 형태마다 다르다. 개발은 src의 .ts를 ts-node로,
    // 프로덕션 이미지는 컴파일된 dist의 .js를 node로 돌려야 한다.
    //
    // 판별 기준이 "src/가 있는가"가 아니라 "ts-node를 해석할 수 있는가"인 이유:
    // pnpm deploy --prod 결과물에는 src/도 그대로 복사돼 들어간다(실측: 이미지
    // 안에 src/database/seeds/*.ts 21개 존재). 반면 devDependency인 ts-node는
    // 빠진다. src 유무로 고르면 프로덕션에서 ts-node 경로를 택해 그대로 실패한다.
    const cwd = process.cwd();
    const tsDir = (root: string) => path.resolve(root, 'src/database/seeds');
    const distDir = (root: string) => path.resolve(root, 'dist/database/seeds');
    const packageRoot =
      [cwd, path.resolve(cwd, 'apps/api')].find(
        (root) => existsSync(tsDir(root)) || existsSync(distDir(root)),
      ) ?? cwd;

    this.appDir = packageRoot;

    const canRunTypeScript = (() => {
      try {
        require.resolve('ts-node', { paths: [packageRoot] });
        return true;
      } catch {
        return false;
      }
    })();

    if (canRunTypeScript && existsSync(tsDir(packageRoot))) {
      this.seedDir = tsDir(packageRoot);
      this.seedRuntime = 'ts-node';
    } else {
      this.seedDir = distDir(packageRoot);
      this.seedRuntime = 'dist';
    }

    if (!existsSync(this.seedDir)) {
      this.logger.error(
        `시드 디렉터리를 찾지 못했습니다: ${this.seedDir} — 동기화가 전부 실패합니다.`,
      );
    } else {
      this.logger.log(`시드 실행 방식: ${this.seedRuntime} (${this.seedDir})`);
    }
  }

  @Cron('0 2 * * *', { name: 'daily-data-sync', timeZone: 'Asia/Seoul' })
  async scheduledSync() {
    this.logger.log('⏰ 자동 데이터 동기화 시작');
    await this.startSync('CRON');
  }

  async startSync(trigger: DataSyncTrigger = 'MANUAL'): Promise<SyncStartResult> {
    // 오래 매달린 RUNNING·PENDING을 먼저 정리한다(락 밖에서 해도 되는 청소).
    await this.clearStaleActiveRuns();

    const runId = randomUUID();
    const { claimed, activeRunId } = await this.claimRun(runId, trigger, SYNC_SEEDS);
    if (!claimed) {
      return {
        success: false,
        message: '이미 동기화 진행 중입니다.',
        runId: activeRunId,
      };
    }

    this.isSyncing = true;
    this.currentRunId = runId;

    void this.executeRun(runId, trigger, SYNC_SEEDS);

    return {
      success: true,
      message: '동기화 시작됨. 진행도는 current run API에서 확인할 수 있습니다.',
      runId,
    };
  }

  async startSeed(seedKey: string, trigger: DataSyncTrigger = 'SEED'): Promise<SyncStartResult> {
    const seed = SYNC_SEEDS.find((item) => item.key === seedKey);
    if (!seed) {
      return {
        success: false,
        message: `알 수 없는 시드입니다: ${seedKey}`,
        runId: null,
      };
    }

    await this.clearStaleActiveRuns();

    const runId = randomUUID();
    const { claimed, activeRunId } = await this.claimRun(runId, trigger, [seed]);
    if (!claimed) {
      return {
        success: false,
        message: '이미 동기화 진행 중입니다.',
        runId: activeRunId,
      };
    }

    this.isSyncing = true;
    this.currentRunId = runId;

    void this.executeRun(runId, trigger, [seed]);

    return {
      success: true,
      message: `${seed.name} 시드 동기화 시작됨.`,
      runId,
    };
  }

  async getRecentLogs(limit = 20) {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    return this.logRepo.find({
      order: { startedAt: 'DESC' },
      take: safeLimit,
    });
  }

  async getCurrentRunProgress() {
    const activeRunId = await this.getActiveRunId();
    if (!activeRunId) {
      return null;
    }

    return this.getRunProgress(activeRunId);
  }

  async getRunProgress(runId: string) {
    const logs = await this.logRepo.find({
      where: { runId },
      order: { orderIndex: 'ASC', startedAt: 'ASC' },
    });

    if (logs.length === 0) {
      return null;
    }

    const seeds = logs.map((log) => this.mapSeedProgress(log));
    const completedSeeds = seeds.filter((seed) => seed.status === 'SUCCESS' || seed.status === 'FAILED').length;
    const startedAt = logs.reduce((min, log) => {
      if (!min) return log.startedAt;
      return log.startedAt < min ? log.startedAt : min;
    }, logs[0]?.startedAt ?? null);
    const finishedSeeds = logs.filter((log) => log.finishedAt);
    const finishedAt = finishedSeeds.length === logs.length
      ? finishedSeeds.reduce((max, log) => {
        if (!max || !log.finishedAt) return log.finishedAt ?? max;
        return log.finishedAt > max ? log.finishedAt : max;
      }, finishedSeeds[0]?.finishedAt ?? null)
      : null;

    const status = logs.some((log) => log.status === 'RUNNING' || log.status === 'PENDING')
      ? 'RUNNING'
      : logs.some((log) => log.status === 'FAILED')
        ? 'FAILED'
        : 'SUCCESS';

    const progressPercent = seeds.length > 0
      ? Math.round(seeds.reduce((sum, seed) => sum + seed.progressPercent, 0) / seeds.length)
      : 0;

    return {
      runId,
      status,
      isActive: this.currentRunId === runId && this.isSyncing,
      startedAt,
      finishedAt,
      totalSeeds: seeds.length,
      completedSeeds,
      progressPercent,
      seeds,
    };
  }

  getSeedCatalog() {
    return SYNC_SEEDS.map(({ key, name, script }) => ({ key, name, script }));
  }

  async getQdrantStats(): Promise<Record<string, unknown>> {
    try {
      const info = await this.qdrant.getCollection(this.collection);
      const result = info as Record<string, unknown>;
      const config = result.config as Record<string, unknown> | undefined;
      const params = config?.params as Record<string, unknown> | undefined;
      const vectors = params?.vectors as Record<string, unknown> | undefined;
      return {
        collection: this.collection,
        pointsCount: result.points_count,
        indexedVectorsCount: result.indexed_vectors_count,
        vectorSize: vectors?.size,
        status: result.status,
      };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  async getNeo4jStats(): Promise<Record<string, unknown>> {
    const session = this.neo4jDriver.session();
    try {
      const labelRes = await session.run(`
        CALL apoc.meta.stats()
        YIELD labels
        RETURN labels
      `).catch(() => null);

      const labelCounts: Record<string, number> = {};
      if (labelRes && labelRes.records.length > 0) {
        const raw = labelRes.records[0].get('labels') as Record<string, unknown>;
        for (const [k, v] of Object.entries(raw)) {
          const n = typeof v === 'object' && v !== null && 'toNumber' in v
            ? (v as { toNumber: () => number }).toNumber()
            : Number(v);
          if (n > 0) labelCounts[k] = n;
        }
      } else {
        const labels = [
          'Policy',
          'WelfareFacility',
          'HousingComplex',
          'HousingAnnouncement',
          'LifeStage',
          'Theme',
          'TargetGroup',
          'Region',
          'FacilityKind',
          'Institution',
        ];
        for (const label of labels) {
          const r = await session.run(`MATCH (n:${label}) RETURN count(n) AS cnt`);
          const cnt = r.records[0]?.get('cnt')?.toNumber?.() ?? 0;
          if (cnt > 0) labelCounts[label] = cnt;
        }
      }

      const relRes = await session.run('MATCH ()-[r]->() RETURN count(r) AS cnt');
      const relCount = relRes.records[0]?.get('cnt')?.toNumber?.() ?? 0;

      return { nodes: labelCounts, relationships: relCount };
    } catch (e) {
      return { error: (e as Error).message };
    } finally {
      await session.close();
    }
  }

  async getSyncStatus() {
    await this.clearStaleActiveRuns();
    const activeRun = await this.getLatestRunAggregate({ activeOnly: true });
    const latestCompletedRun = await this.getLatestRunAggregate({ completedOnly: true });

    return {
      isSyncing: Boolean(activeRun),
      currentRunId: activeRun?.runId ?? null,
      lastSyncAt: latestCompletedRun?.finishedAt ?? null,
      lastResult: latestCompletedRun
        ? {
            success: !latestCompletedRun.hasFailure,
            message: latestCompletedRun.message ?? '',
          }
        : null,
    };
  }

  async getSourceStatuses(): Promise<SyncSourceStatus[]> {
    await this.clearStaleActiveRuns();
    const rows = await this.logRepo.query(`
      SELECT DISTINCT ON ("seedKey")
        id,
        "runId",
        "seedKey",
        "seedName",
        script,
        trigger,
        status,
        "startedAt",
        "finishedAt",
        "durationMs",
        summary,
        phase,
        "vectorCount",
        "graphCount",
        "skippedCount"
      FROM data_sync_logs
      ORDER BY "seedKey", "startedAt" DESC
    `);

    return rows.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      runId: String(row.runId),
      seedKey: String(row.seedKey),
      seedName: String(row.seedName),
      script: String(row.script),
      trigger: row.trigger as DataSyncTrigger,
      status: row.status as DataSyncStatus,
      startedAt: new Date(String(row.startedAt)),
      finishedAt: row.finishedAt ? new Date(String(row.finishedAt)) : null,
      durationMs: row.durationMs === null ? null : Number(row.durationMs),
      summary: row.summary ? String(row.summary) : null,
      phase: row.phase ? String(row.phase) : null,
      vectorCount: row.vectorCount === null ? null : Number(row.vectorCount),
      graphCount: row.graphCount === null ? null : Number(row.graphCount),
      skippedCount: row.skippedCount === null ? null : Number(row.skippedCount),
    }));
  }

  async getFreshnessSnapshots(): Promise<DataFreshnessSnapshot[]> {
    await this.clearStaleActiveRuns();

    const [sourceStatuses, successRows, policyRows, graphRows, cmpetCount, statCount] = await Promise.all([
      this.getSourceStatuses(),
      this.logRepo.query(`
        SELECT DISTINCT ON ("seedKey")
          "seedKey",
          "finishedAt"
        FROM data_sync_logs
        WHERE status = 'SUCCESS'
        ORDER BY "seedKey", "finishedAt" DESC NULLS LAST, "startedAt" DESC
      `),
      this.logRepo.manager.query(`
        SELECT
          source,
          MAX("syncedAt") AS "actualUpdatedAt",
          MAX(COALESCE("applicationEnd", "applicationStart")) AS "latestDataDate",
          COUNT(*)::int AS "recordCount"
        FROM policies
        WHERE source IN ('bokjiro', 'local_bokjiro', 'youth_center', 'gov24', 'static_doc')
        GROUP BY source
      `),
      this.getGraphFreshnessRows(),
      this.getQdrantSourceCount('applyhome_cmpet'),
      this.getQdrantSourceCount('applyhome_stat'),
    ]);

    const actualRows: ActualFreshnessRow[] = [
      ...policyRows.map((row: Record<string, unknown>) => ({
        seedKey: this.policySourceToSeedKey(String(row.source)),
        storage: 'postgres' as const,
        actualUpdatedAt: this.parseDateValue(row.actualUpdatedAt),
        latestDataDate: this.normalizeDateLabel(row.latestDataDate),
        recordCount: row.recordCount === null ? null : Number(row.recordCount),
      })),
      ...graphRows,
      {
        seedKey: 'applyhome-cmpet',
        storage: 'qdrant',
        actualUpdatedAt: null,
        latestDataDate: null,
        recordCount: cmpetCount,
      },
      {
        seedKey: 'applyhome-stat',
        storage: 'qdrant',
        actualUpdatedAt: null,
        latestDataDate: null,
        recordCount: statCount,
      },
    ];

    const actualMap = new Map(actualRows.map((row) => [row.seedKey, row]));
    const statusMap = new Map(sourceStatuses.map((row) => [row.seedKey, row]));
    // 제네릭 명시: successRows가 raw query(any)라 콜백 반환 주석만으로는
    // 컨테이너의 .d.ts 기반 해석에서 튜플 추론이 무너진다(Docker 빌드 실패 이력).
    const successMap = new Map<string, Date | null>(
      successRows.map((row: Record<string, unknown>): [string, Date | null] => [
        String(row.seedKey),
        this.parseDateValue(row.finishedAt),
      ]),
    );

    return SYNC_SEEDS.map((seed) => {
      const actual = actualMap.get(seed.key);
      const latest = statusMap.get(seed.key);
      const lastSuccessSyncAt = successMap.get(seed.key) ?? null;
      const actualUpdatedAt = actual?.actualUpdatedAt ?? null;
      const usesLogFallback = !actualUpdatedAt && Boolean(lastSuccessSyncAt);

      return {
        seedKey: seed.key,
        seedName: seed.name,
        storage: actual?.storage ?? this.defaultStorageForSeed(seed.key),
        actualUpdatedAt,
        latestDataDate: actual?.latestDataDate ?? null,
        recordCount: actual?.recordCount ?? null,
        lastSuccessSyncAt,
        lastRunStatus: latest?.status ?? null,
        freshness: this.determineFreshness(actualUpdatedAt ?? lastSuccessSyncAt ?? null),
        usesLogFallback,
        note: this.buildFreshnessNote({
          seedKey: seed.key,
          actualUpdatedAt,
          lastSuccessSyncAt,
          lastRunStatus: latest?.status ?? null,
          usesLogFallback,
        }),
      };
    });
  }

  /**
   * "진행 중인 실행이 없으면 내 실행을 등록한다"를 원자적으로 처리한다.
   *
   * 왜 필요한가: 예전에는 getActiveRunId()로 확인한 뒤 createRunLogs()로 등록했는데,
   * 그 사이에 틈이 있어서 두 호출이 동시에 들어오면 둘 다 "없음"을 보고 통과했다.
   * 실측(12-13 16:09:22): runId가 다른 CRON 실행 두 개가 같은 초에 시작돼 7개
   * 시드가 중복으로 돌았다. 공공데이터는 일일 호출 한도가 있어서 중복 실행은
   * 그날 치 쿼터를 두 배로 태운다.
   *
   * 확인과 등록을 한 트랜잭션에 넣고 advisory lock으로 감싼다. 등록만 커밋되면
   * 그 뒤 들어오는 호출은 PENDING 행을 보고 스스로 물러나므로, 락은 이 짧은
   * 구간만 지키면 된다. 락을 못 잡으면(= 다른 호출이 바로 지금 등록 중이면)
   * 기다리지 않고 바로 물러난다.
   */
  private async claimRun(
    runId: string,
    trigger: DataSyncTrigger,
    seeds: readonly SyncSeedConfig[],
  ): Promise<{ claimed: boolean; activeRunId: string | null }> {
    return this.logRepo.manager.transaction(async (manager) => {
      const [{ locked }] = (await manager.query('SELECT pg_try_advisory_xact_lock($1) AS locked', [
        SYNC_CLAIM_LOCK_KEY,
      ])) as [{ locked: boolean }];

      if (!locked) {
        const active = await this.findActiveRunId(manager);
        return { claimed: false, activeRunId: active };
      }

      const active = await this.findActiveRunId(manager);
      if (active) return { claimed: false, activeRunId: active };

      await this.createRunLogs(runId, trigger, seeds, manager);
      return { claimed: true, activeRunId: null };
    });
  }

  /** 진행 중(RUNNING·PENDING) 실행의 runId. 트랜잭션 안에서 쓰려고 manager를 받는다. */
  private async findActiveRunId(manager: EntityManager): Promise<string | null> {
    const rows = (await manager.query(
      `SELECT "runId" FROM data_sync_logs
        WHERE status IN ('RUNNING', 'PENDING')
        ORDER BY "startedAt" DESC
        LIMIT 1`,
    )) as Array<{ runId: string }>;
    return rows[0]?.runId ?? null;
  }

  private async createRunLogs(
    runId: string,
    trigger: DataSyncTrigger,
    seeds: readonly SyncSeedConfig[],
    manager?: EntityManager,
  ) {
    const repo = manager ? manager.getRepository(DataSyncLog) : this.logRepo;
    const now = new Date();
    const logs = seeds.map((seed, orderIndex) =>
      repo.create({
        runId,
        seedKey: seed.key,
        seedName: seed.name,
        script: seed.script,
        orderIndex,
        trigger,
        status: seeds.length === 1 ? 'RUNNING' : 'PENDING',
        startedAt: now,
        phase: seeds.length === 1 ? '실행 준비 중' : '대기 중',
      }),
    );

    await repo.save(logs);
  }

  private async executeRun(
    runId: string,
    trigger: DataSyncTrigger,
    seeds: readonly SyncSeedConfig[],
  ) {
    const results: string[] = [];
    const failures: SyncFailure[] = [];
    let allSucceeded = true;

    try {
      const logs = await this.logRepo.find({
        where: { runId },
        order: { orderIndex: 'ASC' },
      });
      const logMap = new Map(logs.map((log) => [log.seedKey, log]));

      for (const seed of seeds) {
        const log = logMap.get(seed.key);
        if (!log) continue;

        const result = await this.executeSeed(seed, runId, trigger, log);
        results.push(result.summary);
        if (!result.success) {
          allSucceeded = false;
          failures.push({ key: seed.key, name: seed.name, reason: result.summary });
        }
      }

      this.logger.log(allSucceeded ? '🎉 전체 데이터 동기화 완료' : '⚠️ 일부 데이터 동기화 실패');
    } catch (error) {
      this.logger.error(`❌ 데이터 동기화 실행 실패: ${(error as Error).message}`);
      // 루프가 끊겼으면 남은 시드는 아예 돌지 않았다. 이것도 알려야 한다.
      allSucceeded = false;
      failures.push({
        key: 'run',
        name: '동기화 실행',
        reason: `❌ 동기화 실행이 중단됐습니다: ${(error as Error).message}`,
      });
    } finally {
      if (this.currentRunId === runId) {
        this.currentRunId = null;
      }
      this.isSyncing = false;
      // 실패를 logger.error로만 남기면 아무도 모른다 — sync-alert.service.ts 참고.
      // alertRunFailure는 내부에서 모든 예외를 삼키므로 await해도 안전하다.
      await this.syncAlert.alertRunFailure({ runId, trigger, failures });
    }
  }

  private async executeSeed(
    seed: SyncSeedConfig,
    runId: string,
    trigger: DataSyncTrigger,
    log: DataSyncLog,
  ): Promise<SeedExecutionResult> {
    this.logger.log(`🌱 ${seed.name} 동기화 중...`);
    const startedAt = new Date();
    await this.logRepo.update(log.id, {
      status: 'RUNNING',
      startedAt,
      finishedAt: null,
      durationMs: null,
      phase: '실행 준비 중',
      stdout: null,
      stderr: null,
      vectorCount: null,
      graphCount: null,
      skippedCount: null,
      itemTotal: null,
      fetchCurrent: null,
      fetchTotal: null,
      processCurrent: null,
      processTotal: null,
      vectorCurrent: null,
      vectorTotal: null,
      graphCurrent: null,
      graphTotal: null,
    });

    // 프로덕션에서는 'pnpm'이 PATH에 없고 ts-node는 devDependency라 빠져 있다.
    // 같은 명령을 그대로 쓰면 매일 밤 12개 시드가 전부 ENOENT로 죽는다.
    const scriptPath = path.join(
      this.seedDir,
      this.seedRuntime === 'dist' ? seed.script.replace(/\.ts$/, '.js') : seed.script,
    );
    const [command, commandArgs]: [string, string[]] =
      this.seedRuntime === 'dist'
        ? [process.execPath, ['-r', 'dotenv/config', scriptPath]]
        : ['pnpm', ['exec', 'ts-node', '-r', 'dotenv/config', '--transpile-only', scriptPath]];
    const child = spawn(
      command,
      commandArgs,
      {
        cwd: this.appDir,
        // 자식 시더에게 "이 실행은 이미 로그가 있다"고 알린다. 알려주지 않으면
        // 시더의 recordSeedRun이 자기 줄을 또 써서, 실행마다 CRON 한 줄과
        // 카운트가 빈 CLI 한 줄이 같은 시각에 쌓였다.
        env: { ...process.env, WELFARE_SEED_RUN_ID: runId },
        stdio: ['ignore', 'pipe', 'pipe'],
        // 별도 process group으로 띄워 dev-watch가 부모(API)에 SIGTERM을 보내도
        // 자식 시드 프로세스에 전파되지 않게 한다. unref()로 부모 이벤트 루프와도 분리.
        detached: true,
      },
    );
    child.unref();
    // pipe가 닫혔을 때 자식이 EPIPE로 죽지 않도록 error는 무시
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    let stdout = '';
    let stderr = '';
    let lastPersistSignature = '';
    let persistQueue = Promise.resolve();

    const enqueuePersist = () => {
      persistQueue = persistQueue
        .then(async () => {
          const progress = this.extractSeedProgress(stdout, stderr);
          const patch = {
            phase: progress.phase ?? null,
            itemTotal: progress.itemTotal ?? null,
            fetchCurrent: progress.fetchCurrent ?? null,
            fetchTotal: progress.fetchTotal ?? null,
            processCurrent: progress.processCurrent ?? null,
            processTotal: progress.processTotal ?? null,
            vectorCurrent: progress.vectorCurrent ?? null,
            vectorTotal: progress.vectorTotal ?? null,
            graphCurrent: progress.graphCurrent ?? null,
            graphTotal: progress.graphTotal ?? null,
            skippedCount: progress.skippedCount ?? null,
            stdout: this.trimOutput(stdout),
            stderr: this.trimStderr(stderr) || null,
          };
          const signature = JSON.stringify(patch);
          if (signature === lastPersistSignature) return;
          lastPersistSignature = signature;
          await this.logRepo.update(log.id, patch);
        })
        .catch((error) => {
          this.logger.warn(`진행도 저장 실패 [${seed.key}]: ${(error as Error).message}`);
        });
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      enqueuePersist();
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      enqueuePersist();
    });

    // 자식이 살아있는 동안 30초마다 updatedAt만 갱신 — fetch 페이지가 길어 stdout이
    // 잠시 없는 구간에서도 stale 자동 정리가 발동하지 않도록 명시적 heartbeat.
    const heartbeat = setInterval(() => {
      this.logRepo
        .query('UPDATE data_sync_logs SET "updatedAt" = NOW() WHERE id = $1', [log.id])
        .catch((error) => {
          this.logger.warn(`heartbeat 갱신 실패 [${seed.key}]: ${(error as Error).message}`);
        });
    }, HEARTBEAT_INTERVAL_MS);

    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? 1));
    }).catch(async (error) => {
      stderr = this.mergeOutput(stderr, (error as Error).message);
      await persistQueue;
      return 1;
    });

    clearInterval(heartbeat);
    await persistQueue;

    const parsed = this.parseSeedOutput(stdout, stderr);
    if (exitCode !== 0 || this.hasFatalStderr(stderr)) {
      const failed: SeedExecutionResult = {
        ...parsed,
        success: false,
        summary: `❌ ${seed.name}: ${exitCode !== 0 ? this.extractErrorSummary(stderr || parsed.summary) : this.extractErrorSummary(stderr)}`,
        stderr: exitCode !== 0 ? this.mergeOutput(parsed.stderr, `exit code ${exitCode}`) : parsed.stderr,
      };
      await this.finishLog(log.id, 'FAILED', startedAt, failed, stdout, stderr);
      this.logger.error(`❌ ${seed.name} 실패: ${failed.summary}`);
      return failed;
    }

    await this.finishLog(log.id, 'SUCCESS', startedAt, parsed, stdout, stderr);
    this.logger.log(`✅ ${seed.name} 완료`);
    return { ...parsed, success: true };
  }

  private async finishLog(
    logId: string,
    status: DataSyncStatus,
    startedAt: Date,
    result: SeedExecutionResult,
    stdout: string,
    stderr: string,
  ) {
    const finishedAt = new Date();
    const progress = this.extractSeedProgress(stdout, stderr);
    await this.logRepo.update(logId, {
      status,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      vectorCount: result.vectorCount,
      graphCount: result.graphCount,
      skippedCount: result.skippedCount,
      summary: result.summary,
      stdout: result.stdout,
      stderr: result.stderr || null,
      phase: status === 'SUCCESS' ? '완료' : progress.phase ?? '실패',
      itemTotal: progress.itemTotal ?? null,
      fetchCurrent: progress.fetchCurrent ?? progress.fetchTotal ?? null,
      fetchTotal: progress.fetchTotal ?? null,
      processCurrent: progress.processCurrent ?? progress.processTotal ?? null,
      processTotal: progress.processTotal ?? null,
      vectorCurrent: progress.vectorCurrent ?? progress.vectorTotal ?? result.vectorCount ?? null,
      vectorTotal: progress.vectorTotal ?? result.vectorCount ?? null,
      graphCurrent: progress.graphCurrent ?? progress.graphTotal ?? result.graphCount ?? null,
      graphTotal: progress.graphTotal ?? result.graphCount ?? null,
    });
  }

  private mapSeedProgress(log: DataSyncLog): SyncRunSeedProgress {
    const progressPercent = this.calculateSeedProgress(log);
    return {
      id: log.id,
      runId: log.runId,
      seedKey: log.seedKey,
      seedName: log.seedName,
      script: log.script,
      orderIndex: log.orderIndex,
      trigger: log.trigger,
      status: log.status,
      startedAt: log.startedAt,
      finishedAt: log.finishedAt ?? null,
      durationMs: log.durationMs ?? null,
      summary: log.summary ?? null,
      phase: log.phase ?? null,
      itemTotal: log.itemTotal ?? null,
      fetchCurrent: log.fetchCurrent ?? null,
      fetchTotal: log.fetchTotal ?? null,
      processCurrent: log.processCurrent ?? null,
      processTotal: log.processTotal ?? null,
      vectorCurrent: log.vectorCurrent ?? null,
      vectorTotal: log.vectorTotal ?? null,
      graphCurrent: log.graphCurrent ?? null,
      graphTotal: log.graphTotal ?? null,
      vectorCount: log.vectorCount ?? null,
      graphCount: log.graphCount ?? null,
      skippedCount: log.skippedCount ?? null,
      stdout: log.stdout ?? null,
      stderr: log.stderr ?? null,
      progressPercent,
      progressLabel: this.buildSeedProgressLabel(log),
    };
  }

  private calculateSeedProgress(log: DataSyncLog) {
    if (log.status === 'SUCCESS' || log.status === 'FAILED') {
      return 100;
    }

    const workTotal = (log.vectorTotal ?? 0) + (log.graphTotal ?? 0);
    const workDone = (log.vectorCurrent ?? 0) + (log.graphCurrent ?? 0);
    if (workTotal > 0) {
      return Math.max(2, Math.min(99, Math.round((workDone / workTotal) * 100)));
    }

    if ((log.processTotal ?? 0) > 0 && log.processCurrent !== null && log.processCurrent !== undefined) {
      return Math.max(2, Math.min(99, Math.round(((log.processCurrent ?? 0) / (log.processTotal ?? 1)) * 100)));
    }

    if ((log.fetchTotal ?? 0) > 0 && log.fetchCurrent !== null && log.fetchCurrent !== undefined) {
      return Math.max(2, Math.min(99, Math.round(((log.fetchCurrent ?? 0) / (log.fetchTotal ?? 1)) * 100)));
    }

    if (log.phase?.includes('변경 없음')) {
      return 100;
    }

    return log.status === 'RUNNING' ? 5 : 0;
  }

  private buildSeedProgressLabel(log: DataSyncLog) {
    if (log.status === 'PENDING') return '대기 중';
    if (log.phase?.includes('변경 없음')) return '변경 없음';

    if ((log.vectorTotal ?? 0) > 0 || (log.graphTotal ?? 0) > 0) {
      const parts = [];
      if ((log.vectorTotal ?? 0) > 0) {
        parts.push(`벡터 ${log.vectorCurrent ?? 0}/${log.vectorTotal}`);
      }
      if ((log.graphTotal ?? 0) > 0) {
        parts.push(`그래프 ${log.graphCurrent ?? 0}/${log.graphTotal}`);
      }
      return parts.join(' · ');
    }

    if ((log.processTotal ?? 0) > 0) {
      return `처리 ${log.processCurrent ?? 0}/${log.processTotal}`;
    }

    if ((log.fetchTotal ?? 0) > 0) {
      return `수집 ${log.fetchCurrent ?? 0}/${log.fetchTotal}`;
    }

    return log.phase ?? '실행 중';
  }

  private extractSeedProgress(stdout: string, stderr: string): SeedProgressSnapshot {
    const output = [stdout, stderr].filter(Boolean).join('\n').replace(/\r/g, '\n');
    const snapshot: SeedProgressSnapshot = {};

    const totalWithPages = this.extractLastNumbers(output, /총\s+(\d+)개(?:[^,\n]*)[, ]\s*(\d+)\s*페이지/g, 2);
    if (totalWithPages) {
      snapshot.itemTotal = totalWithPages[0];
      snapshot.fetchTotal = totalWithPages[1];
    }

    const totalItems = this.extractLastNumbers(output, /총\s+(\d+)개(?:\s+\S+)?/g, 1);
    if (!snapshot.itemTotal && totalItems) {
      snapshot.itemTotal = totalItems[0];
    }

    const regionTarget = this.extractLastNumbers(output, /대상:\s*(\d+)개\s*시군구/g, 1);
    if (regionTarget) {
      snapshot.fetchTotal = regionTarget[0];
    }

    const pageProgress = this.extractLastNumbers(output, /페이지\s+(\d+)\/(\d+)/g, 2);
    const regionProgress = this.extractLastNumbers(output, /수집 중:\s*(\d+)\/(\d+)\s*시군구/g, 2);
    const endpointProgress = this.extractLastNumbers(output, /\b(\d+)\/(\d+)p\b/g, 2);
    const fetchProgress = regionProgress ?? pageProgress ?? endpointProgress;
    if (fetchProgress) {
      snapshot.fetchCurrent = fetchProgress[0];
      snapshot.fetchTotal = fetchProgress[1];
    }

    const processProgress = this.extractLastNumbers(output, /\[(\d+)\/(\d+)\]\s*처리 완료/g, 2);
    if (processProgress) {
      snapshot.processCurrent = processProgress[0];
      snapshot.processTotal = processProgress[1];
    }

    const vectorProgress = this.extractLastNumbers(output, /벡터\s*\[(\d+)\/(\d+)\]\s*처리 완료/g, 2);
    if (vectorProgress) {
      snapshot.vectorCurrent = vectorProgress[0];
      snapshot.vectorTotal = vectorProgress[1];
    }

    const graphProgress = this.extractLastNumbers(output, /그래프\s*\[(\d+)\/(\d+)\]\s*처리 완료/g, 2);
    if (graphProgress) {
      snapshot.graphCurrent = graphProgress[0];
      snapshot.graphTotal = graphProgress[1];
    }

    const vectorGraphSkip = this.extractLastNumbers(
      output,
      /증분 대상\s*-\s*벡터\s*(\d+)[건개],\s*그래프\s*(\d+)[건개],\s*스킵\s*(\d+)[건개]/g,
      3,
    );
    if (vectorGraphSkip) {
      snapshot.vectorTotal = vectorGraphSkip[0];
      snapshot.graphTotal = vectorGraphSkip[1];
      snapshot.skippedCount = vectorGraphSkip[2];
    }

    const vectorOnlySkip = this.extractLastNumbers(
      output,
      /증분 대상\s*-\s*벡터\s*(\d+)[건개],\s*스킵\s*(\d+)[건개]/g,
      2,
    );
    if (!vectorGraphSkip && vectorOnlySkip) {
      snapshot.vectorTotal = vectorOnlySkip[0];
      snapshot.graphTotal = 0;
      snapshot.skippedCount = vectorOnlySkip[1];
    }

    snapshot.phase = this.extractLatestPhase(output);

    return snapshot;
  }

  private extractLatestPhase(output: string) {
    const candidates = [
      /📋[^\n]*수집 중[^\n]*/g,
      /🔍[^\n]*중[^\n]*/g,
      /Qdrant 저장 중[^\n]*/g,
      /Neo4j 업데이트 중[^\n]*/g,
      /✅ 변경 없음[^\n]*/g,
      /🎉[^\n]*완료[^\n]*/g,
      /[^\n]*적재 완료[^\n]*/g,
      /[^\n]*동기화 완료[^\n]*/g,
    ];

    let latest: { index: number; value: string } | null = null;
    for (const pattern of candidates) {
      for (const match of output.matchAll(pattern)) {
        if (match.index === undefined) continue;
        if (!latest || match.index > latest.index) {
          latest = {
            index: match.index,
            value: match[0],
          };
        }
      }
    }

    if (!latest) return null;

    return latest.value
      .replace(/[🚀📋🔍✅🎉⚠️]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private extractLastNumbers(output: string, pattern: RegExp, count: number) {
    let values: number[] | null = null;
    for (const match of output.matchAll(pattern)) {
      values = Array.from({ length: count }, (_, index) => Number(match[index + 1]));
    }
    return values;
  }

  private parseSeedOutput(stdout: string, stderr: string): SeedExecutionResult {
    const output = stdout.trim();
    const lines = output.split('\n').map((line) => line.trim()).filter(Boolean);
    const tail = lines.slice(-4).join('\n');
    const summary = tail || lines.at(-1) || '실행 로그가 없습니다.';

    return {
      success: true,
      summary,
      stdout: this.trimOutput(stdout),
      stderr: this.trimStderr(stderr),
      vectorCount: this.extractLastCount(output, '벡터'),
      graphCount: this.extractLastCount(output, '그래프'),
      skippedCount: this.extractLastCount(output, '스킵'),
    };
  }

  private extractLastCount(output: string, label: string) {
    const patterns = [
      new RegExp(`${label}\\s*[:\\-]?\\s*(\\d+)`, 'g'),
      new RegExp(`${label}\\s+(\\d+)[개건]?`, 'g'),
    ];

    let value: number | null = null;
    for (const pattern of patterns) {
      for (const match of output.matchAll(pattern)) {
        value = Number(match[1]);
      }
      if (value !== null) {
        return value;
      }
    }

    return null;
  }

  private trimOutput(value: string, maxLength = 6000) {
    const trimmed = value.trim();
    if (!trimmed) return '';
    return trimmed.length <= maxLength ? trimmed : trimmed.slice(-maxLength);
  }

  /**
   * stderr 전용 보관. stdout과 달리 뒤가 아니라 앞을 남겨야 한다.
   * 던져진 에러의 메시지와 스택은 맨 위에 있고 그 뒤로 axios가 요청 설정 객체를
   * 통째로 덤프하기 때문에, tail만 남기면 원인이 통째로 날아간다. 실측: 12-13
   * 실패 기록의 저장본이 6,001자 전부 Agent·Symbol 덤프였고 Error도 cause도 없었다.
   * 앞뒤를 함께 남겨 중간만 생략한다 — cause는 덤프 끝에 붙는 경우가 있다.
   */
  private trimStderr(value: string, maxLength = 6000) {
    const trimmed = value.trim();
    if (!trimmed) return '';
    if (trimmed.length <= maxLength) return trimmed;

    const headLength = Math.floor(maxLength * 0.7);
    const tailLength = maxLength - headLength;
    const omitted = trimmed.length - headLength - tailLength;
    return [
      trimmed.slice(0, headLength),
      `\n… (가운데 ${omitted.toLocaleString('ko-KR')}자 생략) …\n`,
      trimmed.slice(-tailLength),
    ].join('');
  }

  private mergeOutput(base: string, extra: string) {
    return this.trimOutput([base, extra].filter(Boolean).join('\n'));
  }

  private hasFatalStderr(stderr: string) {
    const trimmed = stderr.trim();
    if (!trimmed) return false;

    return /(authenticationerror|incorrect api key|invalid_api_key|missing required environment variable|command failed|(^|\b)error(\b|:)|exception)/i.test(
      trimmed,
    );
  }

  private extractErrorSummary(stderr: string) {
    const lines = stderr
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => !DUMP_NOISE.test(line));

    // 우선순위대로 찾는다. 예전에는 /error/i 첫 매치를 집었는데, axios가 실패하면
    // 요청 설정 객체를 통째로 덤프하고 거기에 "error: [Function: handleRequestError],"
    // 라는 속성 줄이 들어 있어서 그게 먼저 걸렸다. 실측(12-13 야간 동기화 실패 14건):
    // 저장된 요약이 전부 "error: [Function: handleRequestError]," 였고, 진짜 원인인
    // "getaddrinfo ENOTFOUND apis.data.go.kr"은 170번째 줄에 있었다.
    // 운영자 알림에 그대로 실려 나가는 문장이라 원인을 못 담으면 알림이 무의미하다.
    for (const pattern of ERROR_SUMMARY_PATTERNS) {
      const hit = lines.find((line) => pattern.test(line));
      if (hit) return this.tidyErrorLine(hit);
    }

    const last = lines.at(-1);
    return last ? this.tidyErrorLine(last) : '실행 중 오류가 발생했습니다.';
  }

  /** 덤프에서 주운 줄을 사람이 읽을 형태로 다듬는다. */
  private tidyErrorLine(line: string) {
    return line
      .replace(/^(?:cause|error|err|reason):\s*/i, '')
      .replace(/,$/, '')
      .slice(0, 300);
  }

  private async getActiveRunId() {
    await this.clearStaleActiveRuns();

    if (this.currentRunId && this.isSyncing) {
      return this.currentRunId;
    }

    const activeRun = await this.getLatestRunAggregate({ activeOnly: true });
    return activeRun?.runId ?? null;
  }

  private async clearStaleActiveRuns() {
    const threshold = new Date(Date.now() - STALE_RUN_THRESHOLD_MS);
    const staleLogs = await this.logRepo.find({
      where: [
        { status: 'RUNNING' as const },
        { status: 'PENDING' as const },
      ],
    });

    const targets = staleLogs.filter((log) => {
      const lastTouched = log.updatedAt ?? log.startedAt;
      return lastTouched.getTime() < threshold.getTime();
    });

    if (targets.length === 0) {
      return 0;
    }

    const finishedAt = new Date();
    await Promise.all(
      targets.map((log) =>
        this.logRepo.update(log.id, {
          status: 'FAILED',
          finishedAt,
          durationMs: finishedAt.getTime() - log.startedAt.getTime(),
          phase: '중단됨',
          summary:
            log.summary?.trim() ||
            '프로세스가 비정상 종료되어 stale RUNNING/PENDING 상태를 FAILED로 정리했습니다.',
          stderr: this.mergeOutput(
            log.stderr ?? '',
            'stale sync log auto-cleanup: process did not finish and exceeded threshold',
          ),
        }),
      ),
    );

    if (this.currentRunId && targets.some((log) => log.runId === this.currentRunId)) {
      this.currentRunId = null;
      this.isSyncing = false;
    }

    this.logger.warn(`stale sync logs cleaned up: ${targets.length}`);
    return targets.length;
  }

  private async getLatestRunAggregate(options?: {
    activeOnly?: boolean;
    completedOnly?: boolean;
  }): Promise<SyncRunAggregate | null> {
    const conditions: string[] = [];

    if (options?.activeOnly) {
      conditions.push(`bool_or(status IN ('RUNNING', 'PENDING')) = true`);
    }

    if (options?.completedOnly) {
      conditions.push(`bool_or(status IN ('RUNNING', 'PENDING')) = false`);
    }

    const whereClause = conditions.length > 0 ? `HAVING ${conditions.join(' AND ')}` : '';
    const rows = await this.logRepo.query(
      `
        SELECT
          "runId",
          MIN("startedAt") AS "startedAt",
          MAX("finishedAt") AS "finishedAt",
          bool_or(status IN ('RUNNING', 'PENDING')) AS "isActive",
          bool_or(status = 'FAILED') AS "hasFailure",
          COUNT(*)::int AS "totalSeeds",
          COUNT(*) FILTER (WHERE status IN ('SUCCESS', 'FAILED'))::int AS "completedSeeds"
        FROM data_sync_logs
        GROUP BY "runId"
        ${whereClause}
        ORDER BY MIN("startedAt") DESC
        LIMIT 1
      `,
    );

    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;

    const runId = String(row.runId);
    const logs = await this.logRepo.find({
      where: { runId },
      order: { orderIndex: 'ASC', startedAt: 'ASC' },
    });

    return {
      runId,
      startedAt: new Date(String(row.startedAt)),
      finishedAt: row.finishedAt ? new Date(String(row.finishedAt)) : null,
      isActive: Boolean(row.isActive),
      hasFailure: Boolean(row.hasFailure),
      totalSeeds: Number(row.totalSeeds),
      completedSeeds: Number(row.completedSeeds),
      message: logs
        .map((log) => log.summary?.trim())
        .filter((summary): summary is string => Boolean(summary))
        .join('\n') || null,
    };
  }

  private async getGraphFreshnessRows(): Promise<ActualFreshnessRow[]> {
    const session = this.neo4jDriver.session();
    try {
      const result = await session.run(`
        CALL {
          MATCH (n:HousingComplex)
          WHERE n.source = 'lh_housing'
          RETURN
            'rental-housing' AS seedKey,
            'neo4j' AS storage,
            count(n) AS recordCount,
            toString(max(n.updatedAt)) AS actualUpdatedAt,
            NULL AS latestDataDate
          UNION ALL
          MATCH (n:WelfareFacility)
          WHERE n.source = 'welfare_facility'
          RETURN
            'facility' AS seedKey,
            'neo4j' AS storage,
            count(n) AS recordCount,
            toString(max(n.updatedAt)) AS actualUpdatedAt,
            NULL AS latestDataDate
          UNION ALL
          MATCH (n:HousingAnnouncement)
          WHERE n.source = 'myhome_announcement'
          RETURN
            'housing-announcement' AS seedKey,
            'neo4j' AS storage,
            count(n) AS recordCount,
            toString(max(n.updatedAt)) AS actualUpdatedAt,
            max(replace(coalesce(n.annoDate, ''), '-', '')) AS latestDataDate
          UNION ALL
          MATCH (n:HousingAnnouncement)
          WHERE n.source = 'applyhome'
          RETURN
            'applyhome' AS seedKey,
            'neo4j' AS storage,
            count(n) AS recordCount,
            toString(max(n.updatedAt)) AS actualUpdatedAt,
            max(replace(coalesce(n.subscptEndde, n.annoDate, ''), '-', '')) AS latestDataDate
        }
        RETURN seedKey, storage, recordCount, actualUpdatedAt, latestDataDate
      `);

      return result.records.map((record) => ({
        seedKey: String(record.get('seedKey')),
        storage: String(record.get('storage')) as ActualFreshnessRow['storage'],
        recordCount: this.toNumberOrNull(record.get('recordCount')),
        actualUpdatedAt: this.parseDateValue(record.get('actualUpdatedAt')),
        latestDataDate: this.normalizeDateLabel(record.get('latestDataDate')),
      }));
    } catch (error) {
      this.logger.warn(`그래프 최신성 조회 실패: ${(error as Error).message}`);
      return [];
    } finally {
      await session.close();
    }
  }

  private async getQdrantSourceCount(source: string): Promise<number | null> {
    try {
      const result = await this.qdrant.count(this.collection, {
        exact: true,
        filter: { must: [{ key: 'source', match: { value: source } }] },
      });
      return result.count;
    } catch (error) {
      this.logger.warn(`Qdrant 최신성 조회 실패 [${source}]: ${(error as Error).message}`);
      return null;
    }
  }

  private determineFreshness(referenceAt: Date | null): DataFreshnessSnapshot['freshness'] {
    if (!referenceAt) return 'missing';

    const ageHours = (Date.now() - referenceAt.getTime()) / (1000 * 60 * 60);
    if (ageHours <= 48) return 'fresh';
    if (ageHours <= 24 * 7) return 'warning';
    return 'stale';
  }

  private buildFreshnessNote(input: {
    seedKey: string;
    actualUpdatedAt: Date | null;
    lastSuccessSyncAt: Date | null;
    lastRunStatus: DataSyncStatus | null;
    usesLogFallback: boolean;
  }): string | null {
    if (input.usesLogFallback) {
      return '실데이터 타임스탬프가 없어 마지막 성공 로그 기준으로 표시합니다.';
    }

    if (input.lastRunStatus === 'FAILED') {
      return '최근 실행이 실패했습니다. 실데이터 시각과 별도로 재동기화가 필요할 수 있습니다.';
    }

    if (input.actualUpdatedAt && input.lastSuccessSyncAt) {
      const diffMs = input.actualUpdatedAt.getTime() - input.lastSuccessSyncAt.getTime();
      if (diffMs > 60 * 60 * 1000) {
        return '실데이터가 로그보다 최신입니다. 직접 시드 실행 또는 로그 누락 가능성이 있습니다.';
      }
      if (diffMs < -24 * 60 * 60 * 1000) {
        return '로그는 더 최근인데 실데이터 갱신 시각은 더 오래됐습니다. 적재 결과를 확인하세요.';
      }
    }

    if (input.seedKey === 'housing-announcement' || input.seedKey === 'applyhome') {
      return '최신 공고일과 접수일은 별도 도메인 날짜로 함께 확인하세요.';
    }

    return null;
  }

  private policySourceToSeedKey(source: string) {
    if (source === 'bokjiro') return 'welfare';
    if (source === 'local_bokjiro') return 'local-welfare';
    if (source === 'youth_center') return 'youth-policy';
    if (source === 'gov24') return 'gov24';
    if (source === 'static_doc') return 'static-docs';
    return source;
  }

  private defaultStorageForSeed(seedKey: string): DataFreshnessSnapshot['storage'] {
    if (
      seedKey === 'welfare' ||
      seedKey === 'local-welfare' ||
      seedKey === 'youth-policy' ||
      seedKey === 'gov24' ||
      seedKey === 'static-docs'
    ) {
      return 'postgres';
    }
    if (seedKey === 'applyhome-cmpet' || seedKey === 'applyhome-stat') {
      return 'qdrant';
    }
    return 'neo4j';
  }

  private parseDateValue(value: unknown): Date | null {
    if (!value) return null;
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }

    const raw = String(value).trim();
    if (!raw) return null;

    if (/^\d{8}$/.test(raw)) {
      const normalized = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T00:00:00+09:00`;
      const parsed = new Date(normalized);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private normalizeDateLabel(value: unknown): string | null {
    if (!value) return null;
    const raw = String(value).trim();
    if (!raw) return null;

    if (/^\d{8}$/.test(raw)) {
      return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    }

    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
      return raw.slice(0, 10);
    }

    const parsed = this.parseDateValue(raw);
    return parsed ? parsed.toISOString().slice(0, 10) : raw;
  }

  private toNumberOrNull(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'object' && value !== null && 'toNumber' in value) {
      return (value as { toNumber: () => number }).toNumber();
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
}
