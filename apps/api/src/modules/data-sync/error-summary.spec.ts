import { describe, expect, it, jest } from '@jest/globals';
import type { ConfigService } from '@nestjs/config';
import type { Repository } from 'typeorm';
import { DataSyncService } from './data-sync.service';
import type { DataSyncLog } from './entities/data-sync-log.entity';
import type { SyncAlertService } from './sync-alert.service';

/**
 * 실패 요약은 운영자 알림 본문에 그대로 실려 나간다. 원인을 담지 못하면
 * 알림이 있으나 마나다 — 실제로 12-13 야간 동기화 실패 14건의 요약이 전부
 * "error: [Function: handleRequestError]," 였다.
 */
function createService() {
  const config = {
    get: (_key: string, fallback?: unknown) => fallback,
    getOrThrow: () => 'test-password',
  } as unknown as ConfigService;

  const logRepo = {
    find: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
  } as unknown as Repository<DataSyncLog>;

  const alerts = { alertRunFailure: jest.fn() } as unknown as SyncAlertService;

  return new DataSyncService(config, logRepo, alerts);
}

/** axios가 실패하면 요청 설정 객체를 통째로 덤프한다. 실제 모양을 줄여 옮긴 것. */
const AXIOS_DUMP_STDERR = [
  'Error: 중앙부처 복지서비스 수집 실패',
  '    at fetchList (/app/src/database/seeds/welfare-api.seed.ts:184:27)',
  '  config: {',
  "    transitional: { silentJSONParsing: true, forcedJSONParsing: true },",
  '    adapter: [ 0, 1, 2 ],',
  '    transformRequest: [ [Function: transformRequest] ],',
  '    error: [Function: handleRequestError],',
  '    httpAgent: Agent {',
  '      _events: [Object: null prototype],',
  '      keepAlive: true,',
  '      Symbol(shapeMode): false',
  '    },',
  '  },',
  '  cause: Error: getaddrinfo ENOTFOUND apis.data.go.kr',
  '      at GetAddrInfoReqWrap.onlookupall [as oncomplete] (node:dns:120:26) {',
  '    errno: -3008,',
  "    code: 'ENOTFOUND',",
  "    syscall: 'getaddrinfo',",
  '  }',
].join('\n');

describe('DataSyncService 실패 요약', () => {
  const service = createService();
  const summarize = (stderr: string) =>
    (service as unknown as { extractErrorSummary(s: string): string }).extractErrorSummary(stderr);

  it('axios 설정 덤프의 함수 속성 줄을 원인으로 집지 않는다', () => {
    const summary = summarize(AXIOS_DUMP_STDERR);

    expect(summary).not.toContain('handleRequestError');
    expect(summary).not.toContain('[Function');
  });

  it('덤프 속에 묻힌 진짜 원인을 끌어낸다', () => {
    expect(summarize(AXIOS_DUMP_STDERR)).toContain('ENOTFOUND');
  });

  it('cause: 접두사를 떼고 사람이 읽을 문장으로 만든다', () => {
    const summary = summarize(['  config: { error: [Function: x], }', '  cause: Error: getaddrinfo ENOTFOUND apis.data.go.kr'].join('\n'));

    expect(summary).toBe('Error: getaddrinfo ENOTFOUND apis.data.go.kr');
  });

  it('공공데이터포털 키 오류를 그대로 전달한다', () => {
    const summary = summarize(
      ['  adapter: [Function: httpAdapter],', 'SERVICE_KEY_IS_NOT_REGISTERED_ERROR'].join('\n'),
    );

    expect(summary).toContain('SERVICE_KEY_IS_NOT_REGISTERED');
  });

  it('일일 호출 한도를 구분해 알린다', () => {
    expect(summarize('LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR')).toContain(
      'LIMITED_NUMBER_OF_SERVICE_REQUESTS',
    );
  });

  it('건질 줄이 없으면 기본 문장을 돌려준다', () => {
    expect(summarize('   \n  \n')).toBe('실행 중 오류가 발생했습니다.');
  });

  it('요약은 알림 본문에 들어갈 길이로 자른다', () => {
    const summary = summarize(`Error: ${'가'.repeat(600)}`);

    expect(summary.length).toBeLessThanOrEqual(300);
  });
});

describe('DataSyncService stderr 보관', () => {
  const service = createService();
  const trim = (value: string) =>
    (service as unknown as { trimStderr(v: string, max?: number): string }).trimStderr(value, 400);

  it('짧으면 그대로 둔다', () => {
    expect(trim('Error: 짧다')).toBe('Error: 짧다');
  });

  it('길면 앞을 남긴다 — 원인은 맨 위에 있다', () => {
    const value = ['Error: 수집 실패', '  at fetchList', ...Array(200).fill('    Symbol(kCapture): false,')].join('\n');
    const out = trim(value);

    expect(out.startsWith('Error: 수집 실패')).toBe(true);
    expect(out).toContain('생략');
    expect(out.length).toBeLessThanOrEqual(460);
  });

  it('덤프 끝에 붙는 cause도 함께 남긴다', () => {
    const value = [
      'Error: 수집 실패',
      ...Array(200).fill('    Symbol(kCapture): false,'),
      '  cause: Error: getaddrinfo ENOTFOUND apis.data.go.kr',
    ].join('\n');
    const out = trim(value);

    expect(out).toContain('Error: 수집 실패');
    expect(out).toContain('ENOTFOUND');
  });

  it('빈 값은 빈 문자열', () => {
    expect(trim('   \n ')).toBe('');
  });
});
