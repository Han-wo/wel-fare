import { describe, expect, it } from '@jest/globals';
import type { UserProfile } from '@welfare-ai/shared-types';
import {
  formatHitlFactsLine,
  parseSupplementFacts,
  type ProfileWithFacts,
} from './profile-facts';
import { QueryAnalysisService } from './query-analysis.service';

describe('parseSupplementFacts', () => {
  it('패널 합성 답변의 라벨 세그먼트를 파싱한다', () => {
    expect(parseSupplementFacts('지역: 서울, 나이대: 30대')).toEqual({
      region: '서울',
      age: '30대',
    });
    expect(parseSupplementFacts('소득: 중위소득 80% 이하, 주거: 월세 거주')).toEqual({
      income: '중위소득 80% 이하',
      housing: '월세 거주',
    });
  });

  it('정책명/분야 등 질문 단위 라벨은 지속 사실로 저장하지 않는다', () => {
    expect(parseSupplementFacts('정책명: 청년월세, 분야: 주거')).toEqual({});
  });

  it('라벨 없는 자유 입력은 패턴으로 추출한다', () => {
    expect(parseSupplementFacts('만 27세고 서울 살아요')).toEqual({
      age: '만 27세',
      region: '서울',
    });
    expect(parseSupplementFacts('무주택이고 차상위예요')).toEqual({
      housing: '무주택',
      income: '차상위',
    });
  });

  it('빈 문자열이나 매칭 없는 입력은 빈 객체', () => {
    expect(parseSupplementFacts('')).toEqual({});
    expect(parseSupplementFacts('그냥 다시 찾아줘')).toEqual({});
  });
});

describe('formatHitlFactsLine', () => {
  it('프로필에 없는 항목만 컨텍스트 한 줄로 만든다', () => {
    const profile = { hitlFacts: { region: '서울', age: '30대' } } as unknown as ProfileWithFacts;
    expect(formatHitlFactsLine(profile)).toBe(
      '- 이전 대화에서 확인한 정보(프로필에 없는 항목): 지역 서울 · 나이대 30대',
    );
  });

  it('사실이 없으면 null', () => {
    expect(formatHitlFactsLine(null)).toBeNull();
    expect(formatHitlFactsLine({} as UserProfile)).toBeNull();
  });

  // 실측 버그: 5주 전 '서울형' 사실이 프로필 '경기도'(sidoCode 41)와 함께
  // 프롬프트에 들어가, 답변 첫 문단이 두 값의 충돌 해명으로 시작했다.
  it('프로필에 값이 있는 필드는 가린다 — 충돌을 LLM에 떠넘기지 않는다', () => {
    const profile = {
      sidoCode: '41',
      incomeBracket: 80,
      hitlFacts: { region: '서울형', income: '저소득' },
    } as unknown as ProfileWithFacts;
    expect(formatHitlFactsLine(profile)).toBeNull();
  });

  it('프로필이 채운 필드만 가리고 나머지는 남긴다', () => {
    const profile = {
      sidoCode: '41',
      hitlFacts: { region: '서울형', age: '20대' },
    } as unknown as ProfileWithFacts;
    expect(formatHitlFactsLine(profile)).toBe(
      '- 이전 대화에서 확인한 정보(프로필에 없는 항목): 나이대 20대',
    );
  });

  // housing은 스키마 기본값 false와 사용자가 고른 false를 구분할 수 없어
  // 의도적으로 가리지 않는다.
  it('주거는 프로필에 isHomeowner가 있어도 남긴다', () => {
    const profile = {
      isHomeowner: false,
      hitlFacts: { housing: '자가' },
    } as unknown as ProfileWithFacts;
    expect(formatHitlFactsLine(profile)).toBe(
      '- 이전 대화에서 확인한 정보(프로필에 없는 항목): 주거 자가',
    );
  });
});

describe('getClarificationRequest + hitlFacts', () => {
  const service = new QueryAnalysisService();

  it('이전 대화에서 확인된 필드는 재질문하지 않는다', () => {
    // 나이만 요구하는 청년 자격 질문 — 프로필은 비었지만 facts.age가 있다.
    const question = '청년 지원 자격이 되나 궁금해요';

    const withoutFacts = service.getClarificationRequest({
      routeType: 'ELIGIBILITY',
      question,
      profile: {} as UserProfile,
    });
    expect(withoutFacts?.missingFields).toContain('age');

    const withFacts = service.getClarificationRequest({
      routeType: 'ELIGIBILITY',
      question,
      profile: { hitlFacts: { age: '20대', income: '중위소득 80% 이하' } } as unknown as ProfileWithFacts,
    });
    expect(withFacts?.missingFields ?? []).not.toContain('age');
    expect(withFacts?.missingFields ?? []).not.toContain('income');
  });
});
