import { describe, expect, it } from '@jest/globals';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

/**
 * 시더가 본문에 박는 [신청링크]를 감시한다.
 *
 * 왜 필요한가 — 2026-12 실측:
 *  - welfare-facility: socialservice.or.kr/...?p_sn=<시설코드> → 코드를 아무
 *    값으로 바꿔도(없는 코드 포함) 응답 MD5가 동일. 시설별 페이지가 아니었다.
 *    3만 건.
 *  - rental-housing: myhome.go.kr/hws/portal/hl/selectRentalHouseInfoList.do
 *    → HTTP 404. 28,525건.
 *  - applyhome-cmpet: applyhome.co.kr/ai/aia/selectAPTLttotPblancDetailView.do
 *    → HTTP 404. 상류가 URL을 주는 applyhome.seed.ts는 selectAPTRemndr...
 *    경로를 쓴다(실측 200). 손으로 지어낸 경로였다. 5,841건.
 *
 * 합쳐서 코퍼스 6만여 건 중 34,366건이 죽은 "바로 신청하기"를 달고 있었다.
 * 아무도 몰랐던 이유는 answer-grounding의 링크 캐비엇이 "답변의 URL이 근거
 * 문서에 있는지"만 보기 때문이다(haystack.includes(url)). 오염원이 코퍼스
 * 자체면 검사는 그걸 정답으로 쓴다. 그래서 하류가 아니라 여기서 막는다.
 *
 * 규칙: [신청링크]의 URL은 상류 응답이 준 필드여야 한다. 베이스 주소를 코드에
 * 적어 조립하려면 실제로 열어 확인하고 아래 목록에 근거를 남긴다.
 */

const SEEDS_DIR = __dirname;

/**
 * 조립을 허용한 [신청링크] 패턴. 추가하려면 세 가지를 확인한다.
 *  1) ID를 바꾸면 응답이 달라지는가 (같으면 딥링크가 아니다)
 *  2) 해당 레코드의 이름이 응답 본문에 나오는가
 *  3) 없는 ID는 오류를 돌려주는가
 */
const ALLOWED_ASSEMBLED_LINKS = [
  // 복지로 복지서비스 상세. 2026-12-07 실측:
  //   WLF00006299 → 200 / 103,452B, 본문에 "지역장애인보건의료센터" 포함
  //   WLF00000054 → 200 / 106,410B, 본문에 "보훈장학금" 포함
  //   WLF99999999 → 200 / 147B, {"code":"EFWSV00001","status":"ERROR"}
  // 세 응답의 MD5가 모두 다르다 — 정책별 딥링크로 확인됨.
  '[신청링크] https://www.bokjiro.go.kr/ssis-tbu/twataa/wlfareInfo/moveTWAT52011M.do?wlfareInfoId=<VAR>',
];

/** 조립된 URL을 ID와 무관하게 비교하기 위한 정규화. */
function normalize(line: string): string {
  return line
    .replace(/\$\{[^}]*\}/g, '<VAR>')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

function seedFiles(): string[] {
  return readdirSync(SEEDS_DIR)
    .filter((name) => name.endsWith('.seed.ts'))
    .sort();
}

/** 본문에 [신청링크]와 리터럴 http를 함께 쓰는 줄 = 코드가 URL을 조립한 줄. */
function collectAssembledLinks(): Array<{ file: string; line: number; text: string }> {
  const found: Array<{ file: string; line: number; text: string }> = [];

  for (const file of seedFiles()) {
    const lines = readFileSync(join(SEEDS_DIR, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (isCommentLine(line)) return;
      if (!line.includes('[신청링크]')) return;
      if (!/https?:\/\//.test(line)) return;
      // 리터럴 URL이 들어간 줄만. `[신청링크] ${url}` 처럼 상류 필드를 쓰는
      // 줄은 http 리터럴이 없어 여기 걸리지 않는다.
      const match = line.match(/\[신청링크\][^`'"]*/);
      if (match) found.push({ file, line: index + 1, text: normalize(match[0]) });
    });
  }

  return found;
}

describe('시더 [신청링크] 정책', () => {
  it('URL을 조립하는 줄은 검증 목록에 등록된 것만 허용한다', () => {
    const unregistered = collectAssembledLinks().filter(
      (entry) => !ALLOWED_ASSEMBLED_LINKS.includes(entry.text),
    );

    expect(
      unregistered.map((entry) => `${entry.file}:${entry.line} ${entry.text}`),
    ).toEqual([]);
  });

  it('죽은 것으로 확인된 경로는 어떤 시더에도 남아 있지 않다', () => {
    // 실측 404 / 비딥링크로 확인된 경로들. 주석에는 남아 있어도 되지만
    // 본문을 만드는 코드에 다시 들어오면 안 된다.
    const deadPaths = [
      'selectRentalHouseInfoList.do',
      'selectAPTLttotPblancDetailView.do',
      'htmlEditor/view.do',
    ];

    const offenders: string[] = [];
    for (const file of seedFiles()) {
      const lines = readFileSync(join(SEEDS_DIR, file), 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (isCommentLine(line)) return;
        for (const dead of deadPaths) {
          if (line.includes(dead)) offenders.push(`${file}:${index + 1} ${dead}`);
        }
      });
    }

    expect(offenders).toEqual([]);
  });

  it('통계 전용 시더는 [신청링크]를 만들지 않는다', () => {
    // 신청할 대상이 없는 레코드에 신청 링크를 달면, prompts.ts의 답변 형식이
    // "[바로 신청하기](URL)"로 렌더해 사용자를 엉뚱한 곳으로 보낸다.
    const statsOnlySeeds = ['applyhome-stat.seed.ts', 'applyhome-cmpet.seed.ts'];

    for (const file of statsOnlySeeds) {
      const lines = readFileSync(join(SEEDS_DIR, file), 'utf8').split('\n');
      const emitting = lines
        .map((line, index) => ({ line, number: index + 1 }))
        .filter((entry) => !isCommentLine(entry.line) && entry.line.includes('[신청링크]'));

      expect(emitting.map((entry) => `${file}:${entry.number}`)).toEqual([]);
    }
  });
});
