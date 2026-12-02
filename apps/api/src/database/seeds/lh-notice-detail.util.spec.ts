import { describe, expect, it } from '@jest/globals';
import {
  MAX_CRITERIA_CHARS,
  buildCriteriaBlock,
  extractCriteria,
  hasSubstantiveCriteria,
  htmlToLines,
} from './lh-notice-detail.util';

/** 실제 LH 상세 페이지에서 가져온 문장들로 만든 축소 픽스처. */
const REAL_SHAPE = `
<html><head><title>공고</title>
<script>var x = "신청자격 이건 스크립트라 무시돼야 한다";</script>
<style>.a{content:"무주택"}</style>
</head><body>
<div class="skip">웹접근성 품질마크 인증 기준에 맞게 구축</div>
<ul><li>바로가기</li><li>닫기</li></ul>
<h3>2026년 청년 전세임대 1순위 입주자 수시모집</h3>
<table>
  <tr><td>대상 :청년(1순위,자립준비청년),다자녀,신혼&middot;신생아(&#8544;, &#8545;)</td></tr>
  <tr><td>신청자격 : 구분, 세부자격요건에 대한 정보 제공</td></tr>
  <tr><td>신청일 현재 본인이 무주택자이면서 혼인 중이 아닌 취업준비생, 대학생, 19세 이상 39세 이하 청년으로 아래 1순위 유형 중 어느 하나에 해당하는 자</td></tr>
  <tr><td>세대주 본인 + 배우자 + 만 19세 이상의 세대원(세대주의 직계존비속) 소득 합산</td></tr>
  <tr><td>사업대상지역 : 전국</td></tr>
</table>
<p>자동차 &amp; 자산 기준 변경 안내</p>
<p>고객센터 운영시간 평일 09~18시</p>
</body></html>
`;

describe('htmlToLines', () => {
  it('script와 style 안의 글자는 버린다', () => {
    const lines = htmlToLines(REAL_SHAPE).join('\n');
    expect(lines).not.toContain('이건 스크립트라 무시돼야 한다');
    expect(lines).not.toContain('.a{');
  });

  it('블록 태그를 줄바꿈으로 바꿔 문장이 붙지 않게 한다', () => {
    const lines = htmlToLines('<td>첫째 줄</td><td>둘째 줄</td>');
    expect(lines).toEqual(['첫째 줄', '둘째 줄']);
  });

  it('HTML 엔티티를 푼다 — &amp;를 마지막에 풀어 이중 해석을 막는다', () => {
    expect(htmlToLines('<p>A &amp;lt; B</p>')).toEqual(['A &lt; B']);
    expect(htmlToLines('<p>신혼&middot;신생아</p>')).toEqual(['신혼·신생아']);
  });
});

describe('extractCriteria', () => {
  it('자격 문장을 뽑는다', () => {
    const out = extractCriteria(REAL_SHAPE);
    const joined = out.join('\n');

    expect(joined).toContain('19세 이상 39세 이하');
    expect(joined).toContain('무주택자');
    expect(joined).toContain('사업대상지역');
    expect(joined).toContain('대상 :청년(1순위');
  });

  it('페이지 장식과 상용구는 버린다', () => {
    const joined = extractCriteria(REAL_SHAPE).join('\n');
    expect(joined).not.toContain('웹접근성');
    expect(joined).not.toContain('바로가기');
    expect(joined).not.toContain('고객센터');
  });

  it('같은 문장이 반복되면 한 번만 넣는다', () => {
    const repeated = Array.from(
      { length: 20 },
      () => '<td>신청일 현재 본인이 무주택자이면서 혼인 중이 아닌 취업준비생입니다</td>',
    ).join('');
    expect(extractCriteria(`<table>${repeated}</table>`)).toHaveLength(1);
  });

  it('추출 길이를 상한으로 자른다 — 파싱이 틀어져도 본문이 터지지 않게', () => {
    const many = Array.from(
      { length: 400 },
      (_, i) => `<td>${i}번 신청자격 설명이 길게 이어지는 문장입니다 그리고 계속됩니다</td>`,
    ).join('');
    const out = extractCriteria(`<table>${many}</table>`);
    expect(out.join('').length).toBeLessThanOrEqual(MAX_CRITERIA_CHARS);
  });

  it('자격 문장이 없으면 빈 배열 — 호출부가 이 사실을 보고해야 한다', () => {
    expect(extractCriteria('<html><body><p>오늘 날씨가 좋습니다</p></body></html>')).toEqual([]);
  });

  it('LH가 페이지 구조를 바꿔 태그만 남아도 터지지 않는다', () => {
    expect(() => extractCriteria('<div><span></span></div>')).not.toThrow();
    expect(extractCriteria('')).toEqual([]);
  });
});

describe('buildCriteriaBlock', () => {
  it('추출되면 [신청자격] 블록을 만든다', () => {
    const block = buildCriteriaBlock(REAL_SHAPE);
    expect(block).not.toBeNull();
    expect(block).toContain('[신청자격]');
    expect(block).toContain('- 신청일 현재 본인이 무주택자');
  });

  it('추출이 없으면 null — 안내문 폴백으로 넘긴다', () => {
    expect(buildCriteriaBlock('<p>무관한 내용</p>')).toBeNull();
  });
});

describe('표 머리글·절차 안내 걸러내기', () => {
  it("표 summary 속성이 평문으로 흘러나온 줄을 버린다", () => {
    const joined = extractCriteria(REAL_SHAPE).join('\n');
    expect(joined).not.toContain('세부자격요건에 대한 정보 제공');
  });

  it('머리글만 남은 줄을 버린다', () => {
    const html = '<td>세부자격요건</td><td>공통신청자격</td><td>구분</td>';
    expect(extractCriteria(html)).toEqual([]);
  });

  it('자격이 아니라 절차·링크 안내인 줄을 버린다', () => {
    const html = [
      '<td>청약자격확인 바로가기 영역 표시"></td>',
      '<td>신청서를 잘못 작성하여 불이익을 받는 일이 없도록 숙지하시기 바랍니다.</td>',
      '<td>현장접수 시 혼잡 방지를 위하여 고령자(65세 이상) 및 장애인을 도와드립니다.</td>',
    ].join('');
    expect(extractCriteria(html)).toEqual([]);
  });
});

describe('hasSubstantiveCriteria', () => {
  it('이 공고만의 조건이 있으면 true', () => {
    expect(hasSubstantiveCriteria(['19세 이상 39세 이하 청년으로 무주택자'])).toBe(true);
  });

  it('모든 공고에 공통인 안내문만이면 false', () => {
    expect(
      hasSubstantiveCriteria([
        '세대주 본인 + 배우자 + 만 19세 이상의 세대원(세대주의 직계존비속) 소득 합산',
        '소득계산방법',
      ]),
    ).toBe(false);
  });

  it('빈 배열은 false', () => {
    expect(hasSubstantiveCriteria([])).toBe(false);
  });
});

describe('buildCriteriaBlock — 일반 안내문만이면 블록을 만들지 않는다', () => {
  it('공통 안내문 한 줄만 뽑히면 null — 자격을 확인했다고 오해시키지 않는다', () => {
    const html =
      '<td>세대주 본인 + 배우자 + 만 19세 이상의 세대원(세대주의 직계존비속) 소득 합산</td>';
    // 추출 자체는 된다.
    expect(extractCriteria(html)).toHaveLength(1);
    // 그래도 블록은 만들지 않는다.
    expect(buildCriteriaBlock(html)).toBeNull();
  });

  it('실질 조건이 하나라도 있으면 공통 안내문까지 함께 싣는다', () => {
    const html = [
      '<td>신청일 현재 본인이 무주택자이면서 혼인 중이 아닌 19세 이상 39세 이하 청년</td>',
      '<td>세대주 본인 + 배우자 + 만 19세 이상의 세대원(세대주의 직계존비속) 소득 합산</td>',
    ].join('');
    const block = buildCriteriaBlock(html);
    expect(block).toContain('무주택자');
    expect(block).toContain('소득 합산');
  });
});
