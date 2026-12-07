import { describe, expect, it } from '@jest/globals';
import { checkAnswerGrounding } from './answer-grounding';

/**
 * 링크 그라운딩 판정.
 *
 * 환각 링크를 잡는 건 복지 도메인에서 가장 중요한 검사다 — 가짜 신청
 * 페이지로 유도하면 직접적 피해가 생긴다. 동시에 멀쩡한 링크에 경고가
 * 붙으면 사용자가 경고를 무시하게 되므로, 스킴 차이 같은 표기 편차는
 * 같은 주소로 봐야 한다.
 */

const docs = (content: string) => [{ title: null, content }];

describe('checkAnswerGrounding 링크 판정', () => {
  it('근거에 그대로 있는 링크는 grounded다', () => {
    const result = checkAnswerGrounding(
      '자세한 내용은 https://www.pajusenior.or.kr 를 보세요.',
      docs('[홈페이지] https://www.pajusenior.or.kr'),
    );
    expect(result.ungrounded.links).toEqual([]);
    expect(result.grounded).toBe(true);
  });

  it('근거가 스킴 없이 저장했고 답변이 http를 붙인 경우도 grounded다', () => {
    // 사회복지시설 API는 homepageAddr에 스킴을 붙일 때도, 안 붙일 때도 있다.
    const result = checkAnswerGrounding(
      '[바로가기](http://www.nyjbrc.com)',
      docs('[홈페이지] www.nyjbrc.com'),
    );
    expect(result.ungrounded.links).toEqual([]);
  });

  it('https ↔ http 차이만 있는 경우도 grounded다', () => {
    const result = checkAnswerGrounding(
      '신청: https://www.example.or.kr/apply',
      docs('[신청링크] http://www.example.or.kr/apply'),
    );
    expect(result.ungrounded.links).toEqual([]);
  });

  it('끝 슬래시 차이만 있는 경우도 grounded다', () => {
    const result = checkAnswerGrounding(
      '홈페이지 http://www.gapyeongjb.or.kr',
      docs('[홈페이지] http://www.gapyeongjb.or.kr/'),
    );
    expect(result.ungrounded.links).toEqual([]);
  });

  it('근거에 없는 링크는 여전히 ungrounded다', () => {
    // 스킴을 벗겨도 호스트 자체가 근거에 없으면 걸려야 한다.
    const result = checkAnswerGrounding(
      '여기서 신청하세요: https://fake-welfare-apply.example.com/go',
      docs('[홈페이지] https://www.pajusenior.or.kr'),
    );
    expect(result.ungrounded.links).toEqual([
      'https://fake-welfare-apply.example.com/go',
    ]);
    expect(result.grounded).toBe(false);
  });

  it('근거가 비어 있으면 모든 링크가 ungrounded다', () => {
    const result = checkAnswerGrounding('http://www.nyjbrc.com', []);
    expect(result.ungrounded.links).toEqual(['http://www.nyjbrc.com']);
  });

  it('링크가 없는 답변은 grounded다', () => {
    const result = checkAnswerGrounding('가까운 복지관에 문의하세요.', docs('아무 내용'));
    expect(result.links).toEqual([]);
    expect(result.grounded).toBe(true);
  });
});
