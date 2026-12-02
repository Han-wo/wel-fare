import { describe, expect, it } from '@jest/globals';
import { roundRobinByProvince } from './region-rotation.util';

type R = { brtcCode: string; signguCode: string };

const r = (brtcCode: string, signguCode: string): R => ({ brtcCode, signguCode });

describe('roundRobinByProvince', () => {
  it('모든 시군구를 한 번씩만 돌려준다', () => {
    const input = [r('11', '1'), r('11', '2'), r('41', '1'), r('46', '1'), r('46', '2')];
    const out = roundRobinByProvince(input);

    expect(out).toHaveLength(input.length);
    expect(new Set(out.map((x) => `${x.brtcCode}_${x.signguCode}`)).size).toBe(input.length);
  });

  it('시도별로 하나씩 번갈아 뽑는다', () => {
    const input = [r('11', 'a'), r('11', 'b'), r('11', 'c'), r('41', 'a'), r('46', 'a')];
    const out = roundRobinByProvince(input).map((x) => x.brtcCode);

    // 첫 세 개는 서로 다른 시도여야 한다 (11, 41, 46)
    expect(new Set(out.slice(0, 3)).size).toBe(3);
  });

  it('중간에 끊겨도 모든 시도가 포함된다 — 편차 방지의 핵심', () => {
    // 서울 100개, 나머지 시도는 2개씩인 비대칭 상황
    const input: R[] = [];
    for (let i = 0; i < 100; i++) input.push(r('11', `s${i}`));
    for (const code of ['41', '26', '46', '47', '48']) {
      input.push(r(code, 'a'), r(code, 'b'));
    }

    const out = roundRobinByProvince(input);
    // 한도에 걸려 앞쪽 20개만 처리했다고 가정
    const partial = out.slice(0, 20);
    const provinces = new Set(partial.map((x) => x.brtcCode));

    expect(provinces).toEqual(new Set(['11', '41', '26', '46', '47', '48']));
  });

  it('지역 코드 순 그대로였다면 한 시도에만 몰린다 (대조군)', () => {
    const input: R[] = [];
    for (let i = 0; i < 100; i++) input.push(r('11', `s${i}`));
    input.push(r('41', 'a'), r('46', 'a'));

    const naive = new Set(input.slice(0, 20).map((x) => x.brtcCode));
    expect(naive).toEqual(new Set(['11']));

    const fixed = new Set(roundRobinByProvince(input).slice(0, 20).map((x) => x.brtcCode));
    expect(fixed.size).toBeGreaterThan(1);
  });

  it('빈 입력은 빈 배열', () => {
    expect(roundRobinByProvince([])).toEqual([]);
  });

  it('시도가 하나뿐이면 원래 순서를 유지한다', () => {
    const input = [r('11', 'a'), r('11', 'b'), r('11', 'c')];
    expect(roundRobinByProvince(input)).toEqual(input);
  });
});
