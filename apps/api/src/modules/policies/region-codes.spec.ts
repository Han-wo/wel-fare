import { describe, expect, it } from '@jest/globals';
import {
  canonicalSidoCode,
  expandSidoCodes,
  expandSidoNames,
  getSidoCode,
  getSidoName,
  getSidoShortName,
  sidoCodeFromOrgName,
  SIDO_UI_CHOICES,
} from '@welfare-ai/shared-utils';
import { policyMatchesProfile } from '../notifications/notification-rules';

/**
 * 지역 코드 개편 대응.
 *
 * 상류가 소스마다 개편 전·후 코드를 섞어서 준다(실측 2026-12-09: youth_center는
 * 12/51/52, local_bokjiro는 42/45/46). 한쪽만 비교하면 해당 지역 사용자가 정책을
 * 통째로 놓친다 — 광주는 구 코드 29로 매칭되는 정책이 0건이었다.
 */

describe('expandSidoCodes', () => {
  it('개편된 지역은 신·구 코드를 함께 돌려준다', () => {
    expect(new Set(expandSidoCodes('42'))).toEqual(new Set(['42', '51']));
    expect(new Set(expandSidoCodes('51'))).toEqual(new Set(['51', '42']));
    expect(new Set(expandSidoCodes('45'))).toEqual(new Set(['45', '52']));
    expect(new Set(expandSidoCodes('52'))).toEqual(new Set(['52', '45']));
  });

  it('광주·전남은 통합 코드 12를 포함한다 — 이게 0건의 원인이었다', () => {
    expect(expandSidoCodes('29')).toContain('12');
    expect(expandSidoCodes('46')).toContain('12');
  });

  it('광주와 전남을 서로 섞지는 않는다', () => {
    // 통합 전 서로 다른 지역이다. 광주 사용자에게 전남 전용 정책을 내보내면 안 된다.
    expect(expandSidoCodes('29')).not.toContain('46');
    expect(expandSidoCodes('46')).not.toContain('29');
  });

  it('통합 코드로 저장된 사용자는 양쪽 구 코드를 모두 포함한다', () => {
    expect(new Set(expandSidoCodes('12'))).toEqual(new Set(['12', '29', '46']));
  });

  it('개편과 무관한 지역은 자기 코드만 돌려준다', () => {
    expect(expandSidoCodes('11')).toEqual(['11']);
    expect(expandSidoCodes('41')).toEqual(['41']);
  });

  it('빈 값은 빈 배열 — 호출부가 전국으로 다룬다', () => {
    expect(expandSidoCodes(null)).toEqual([]);
    expect(expandSidoCodes(undefined)).toEqual([]);
    expect(expandSidoCodes('')).toEqual([]);
    expect(expandSidoCodes('  ')).toEqual([]);
  });
});

describe('expandSidoNames', () => {
  it('적재된 현행 명칭으로 바꾼다', () => {
    // 사회복지시설 데이터는 현행 명칭만 쓴다(실측: '강원도' 0건).
    expect(expandSidoNames('42')).toEqual(['강원특별자치도']);
    expect(expandSidoNames('45')).toEqual(['전북특별자치도']);
  });

  it('광주는 통합 명칭도 함께 돌려준다', () => {
    expect(expandSidoNames('29')).toEqual(['광주광역시', '전남광주통합특별시']);
  });
});

describe('canonicalSidoCode', () => {
  it('구 코드를 현행 코드로 수렴시킨다 — Region 노드가 지역당 하나가 되게', () => {
    expect(canonicalSidoCode('42')).toBe('51');
    expect(canonicalSidoCode('45')).toBe('52');
  });

  it('광주·전남은 수렴시키지 않는다', () => {
    expect(canonicalSidoCode('29')).toBe('29');
    expect(canonicalSidoCode('46')).toBe('46');
  });

  it('나머지는 그대로', () => {
    expect(canonicalSidoCode('11')).toBe('11');
    expect(canonicalSidoCode('')).toBe('');
    expect(canonicalSidoCode(null)).toBe('');
  });
});

describe('명칭 ↔ 코드', () => {
  it('개편 전 명칭도 현행 코드로 해석한다', () => {
    expect(getSidoCode('강원도')).toBe('51');
    expect(getSidoCode('전라북도')).toBe('52');
    expect(getSidoCode('강원특별자치도')).toBe('51');
  });

  it('통합 명칭을 해석한다 — 예전에는 undefined가 되어 지역이 통째로 날아갔다', () => {
    expect(getSidoCode('전남광주통합특별시')).toBe('12');
  });

  it('구 코드도 현행 명칭으로 보여준다', () => {
    expect(getSidoName('42')).toBe('강원특별자치도');
    expect(getSidoName('45')).toBe('전북특별자치도');
    expect(getSidoName('12')).toBe('전남광주통합특별시');
  });

  it('짧은 명칭은 신·구 코드가 같은 지역을 가리킨다', () => {
    expect(getSidoShortName('42')).toBe('강원');
    expect(getSidoShortName('51')).toBe('강원');
  });
});

describe('SIDO_UI_CHOICES', () => {
  it('17개 광역자치단체가 모두 있다 — 강원이 모든 화면에서 빠져 있었다', () => {
    expect(SIDO_UI_CHOICES).toHaveLength(17);
    expect(SIDO_UI_CHOICES.map((c) => c.name)).toContain('강원특별자치도');
  });

  it('현행 코드로 저장한다 — 구 코드가 더 퍼지지 않게', () => {
    const codes = SIDO_UI_CHOICES.map((c) => c.code);
    expect(codes).toContain('51');
    expect(codes).toContain('52');
    expect(codes).not.toContain('42');
    expect(codes).not.toContain('45');
  });

  it('선택지마다 표시명이 코드의 현행 명칭과 일치한다', () => {
    for (const { code, name } of SIDO_UI_CHOICES) {
      expect(getSidoName(code)).toBe(name);
    }
  });
});

describe('policyMatchesProfile 지역 판정', () => {
  const policy = (sidoCodes: string[] | null) => ({
    id: 'p1',
    name: '테스트 정책',
    sidoCodes,
    minAge: null,
    maxAge: null,
  });
  const profile = (sidoCode: string | null) => ({ userId: 'u1', sidoCode, age: null });

  it('전국 정책(ALL)은 모든 지역에 매칭된다 — 예전에는 한 건도 안 나갔다', () => {
    expect(policyMatchesProfile(policy(['ALL']), profile('11'))).toBe(true);
    expect(policyMatchesProfile(policy(['ALL']), profile(null))).toBe(true);
  });

  it('sidoCodes가 비어 있으면 전국으로 본다', () => {
    expect(policyMatchesProfile(policy(null), profile('11'))).toBe(true);
    expect(policyMatchesProfile(policy([]), profile('11'))).toBe(true);
  });

  it('구 코드로 적재된 정책이 현행 코드 사용자에게 매칭된다', () => {
    expect(policyMatchesProfile(policy(['42']), profile('51'))).toBe(true);
  });

  it('통합 코드로 적재된 정책이 광주 사용자에게 매칭된다', () => {
    expect(policyMatchesProfile(policy(['12']), profile('29'))).toBe(true);
  });

  it('다른 지역 정책은 여전히 걸러진다', () => {
    expect(policyMatchesProfile(policy(['11']), profile('41'))).toBe(false);
    expect(policyMatchesProfile(policy(['46']), profile('29'))).toBe(false);
  });

  it('지역 미입력 사용자는 지역 한정 정책을 받지 않는다', () => {
    expect(policyMatchesProfile(policy(['11']), profile(null))).toBe(false);
  });
});

describe('sidoCodeFromOrgName', () => {
  it('소관기관명 앞머리에서 시도를 뽑는다', () => {
    expect(sidoCodeFromOrgName('부산광역시')).toBe('26');
    expect(sidoCodeFromOrgName('경기도 군포시')).toBe('41');
    expect(sidoCodeFromOrgName('강원특별자치도 태백시')).toBe('51');
    expect(sidoCodeFromOrgName('충청남도')).toBe('44');
  });

  it('더 긴 이름을 먼저 맞춘다 — 전남광주통합특별시가 전라남도로 새면 안 된다', () => {
    expect(sidoCodeFromOrgName('전남광주통합특별시')).toBe('12');
    expect(sidoCodeFromOrgName('전라남도 순천시')).toBe('46');
  });

  it('개편 전 명칭도 현행 코드로 돌려준다', () => {
    expect(sidoCodeFromOrgName('강원도 춘천시')).toBe('51');
    expect(sidoCodeFromOrgName('전라북도 전주시')).toBe('52');
  });

  it('시도를 못 뽑으면 undefined — 호출부가 전국으로 다룬다', () => {
    expect(sidoCodeFromOrgName('보건복지부')).toBeUndefined();
    expect(sidoCodeFromOrgName('기술보증기금')).toBeUndefined();
    // 자치구 산하 기관은 시도명이 안 붙는다. 지금은 전국으로 떨어진다.
    expect(sidoCodeFromOrgName('용산구시설관리공단')).toBeUndefined();
    expect(sidoCodeFromOrgName('')).toBeUndefined();
    expect(sidoCodeFromOrgName(null)).toBeUndefined();
  });
});

describe('sidoCodeFromOrgName — 짧은 기관명', () => {
  it('공식 명칭이 안 붙은 지방 공기업도 잡는다', () => {
    expect(sidoCodeFromOrgName('부산시설공단')).toBe('26');
    expect(sidoCodeFromOrgName('인천교통공사')).toBe('28');
    expect(sidoCodeFromOrgName('전남신용보증재단')).toBe('46');
    expect(sidoCodeFromOrgName('부산진구')).toBe('26');
  });

  it('지역명으로 시작해도 사업이 전국이면 지역을 붙이지 않는다', () => {
    // 과소 포함(받을 수 있는 복지가 안 보임)이 과다 포함보다 나쁘다.
    expect(sidoCodeFromOrgName('서울올림픽기념국민체육진흥공단')).toBeUndefined();
    expect(sidoCodeFromOrgName('인천국제공항공사')).toBeUndefined();
    expect(sidoCodeFromOrgName('한국장학재단')).toBeUndefined();
  });

  it('공식 명칭이 앞에 오면 전국 표식이 있어도 그 지역이다', () => {
    expect(sidoCodeFromOrgName('서울특별시 국제교류과')).toBe('11');
  });
});
