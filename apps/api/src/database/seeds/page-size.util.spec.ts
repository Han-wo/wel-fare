import { describe, expect, it } from '@jest/globals';
import { effectivePageSize } from './page-size.util';

describe('effectivePageSize', () => {
  it('1,000건이 그대로 먹혔다 — 전체 1,200건 중 1,000건 수신', () => {
    expect(effectivePageSize({ requested: 1000, total: 1200, received: 1000 })).toBe(1000);
  });

  it('100건으로 깎였다 — 전체 177건인데 100건만 왔다', () => {
    expect(effectivePageSize({ requested: 1000, total: 177, received: 100 })).toBe(100);
  });

  it('300건으로 깎였다 — 폴백 상수를 추측하지 않으므로 중간 크기도 잡아낸다', () => {
    expect(effectivePageSize({ requested: 1000, total: 1200, received: 300 })).toBe(300);
  });

  it('지역 레코드가 177건뿐이면 요청값을 유지한다 — 다음 페이지를 요청하지 않는다', () => {
    expect(effectivePageSize({ requested: 1000, total: 177, received: 177 })).toBe(1000);
  });

  it('전체가 100건이고 100건 받았으면 요청값 유지 — 깎였는지 알 수 없고 알 필요도 없다', () => {
    expect(effectivePageSize({ requested: 1000, total: 100, received: 100 })).toBe(1000);
  });

  it('0건 응답은 요청값을 유지한다 — 0을 돌려주면 페이지 수가 Infinity가 된다', () => {
    expect(effectivePageSize({ requested: 1000, total: 0, received: 0 })).toBe(1000);
    expect(effectivePageSize({ requested: 1000, total: 500, received: 0 })).toBe(1000);
  });

  it('처음부터 100건으로 요청했으면 100건이 그대로 유지된다', () => {
    expect(effectivePageSize({ requested: 100, total: 177, received: 100 })).toBe(100);
  });

  it('받은 건수가 요청값보다 큰 이상 응답은 요청값으로 막는다', () => {
    expect(effectivePageSize({ requested: 100, total: 5000, received: 4000 })).toBe(100);
  });
});

describe('effectivePageSize — 페이지 수 계산까지 이어서 검증', () => {
  /** 시드가 하는 계산을 그대로 재현한다. */
  const pagesFor = (requested: number, total: number, received: number) =>
    Math.ceil(total / effectivePageSize({ requested, total, received }));

  it('300건 제한을 못 잡으면 1,200건 중 600건만 받는다 — 회귀 방지', () => {
    // 잘못된 판정(1,000 유지)이면 2페이지로 끝나 601~1200이 누락된다.
    expect(Math.ceil(1200 / 1000)).toBe(2);
    // 올바른 판정이면 4페이지를 돈다.
    expect(pagesFor(1000, 1200, 300)).toBe(4);
  });

  it('100건 제한이면 177건을 2페이지로 받는다', () => {
    expect(pagesFor(1000, 177, 100)).toBe(2);
  });

  it('제한이 없으면 1,200건을 2페이지로 받는다', () => {
    expect(pagesFor(1000, 1200, 1000)).toBe(2);
  });
});
