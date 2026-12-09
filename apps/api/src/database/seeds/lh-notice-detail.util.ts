/**
 * LH 공고 상세 페이지에서 신청자격 문장만 추출한다.
 *
 * 왜 필요한가: 공공데이터포털 LH 공고 API는 메타데이터(제목·일정·지역·링크)만
 * 준다. 자격 기준은 apply.lh.or.kr 상세 페이지와 첨부 공고문에 있다. 그래서
 * "청년 전세임대 1순위 나 신청 가능해?"에 답할 근거가 없었고, 자격 판정이
 * "대조할 수 없음"만 늘어놓는 표가 됐다.
 *
 * 상세 페이지 HTML에는 실제로 쓸 만한 문장이 있다(실측):
 *   "신청일 현재 본인이 무주택자이면서 혼인 중이 아닌 취업준비생, 대학생,
 *    19세 이상 39세 이하 청년으로 아래 1순위 유형 중 어느 하나에 해당하는 자"
 * 페이지 전체는 53,312자지만 자격 관련은 584자(1.1%)다. 나머지는 내비게이션,
 * 반복되는 순위 표, 푸터라 임베딩에 넣으면 노이즈만 는다.
 *
 * ⚠️ 이건 공식 API가 아니라 HTML 파싱이다. LH가 페이지를 바꾸면 추출이 0줄이
 *    된다. 그래서 호출부는 "0줄"을 조용히 넘기지 않고 건수를 보고해야 한다.
 */

/** 임베딩에 넣을 자격 텍스트 상한. 추출이 잘못돼도 본문이 터지지 않게 한다. */
export const MAX_CRITERIA_CHARS = 2000;

/** 한 줄로 인정할 길이 범위. 너무 짧으면 라벨, 너무 길면 표가 통째로 붙은 것. */
const MIN_LINE = 6;
const MAX_LINE = 300;

/** 자격으로 볼 문장 패턴. */
const CRITERIA_PATTERNS: RegExp[] = [
  /^대\s*상\s*[:：]/,
  /신청자격/,
  /입주자격/,
  /자격\s*요건/,
  /^\s*\d?\s*순위\s*[:：(]/,
  /소득\s*(기준|요건)/,
  /자산\s*(기준|요건)/,
  /중위소득/,
  /무주택/,
  /사업대상지역/,
  /만\s*\d+\s*세/,
  /\d+\s*세\s*(이상|이하|미만|초과)/,
];

/**
 * 자격과 무관한 상용구. 이게 없으면 "웹접근성 품질마크 인증 기준" 같은
 * 페이지 장식이 섞여 들어온다.
 */
const NOISE_PATTERNS: RegExp[] = [
  /웹접근성|품질마크|바로가기|자바스크립트|브라우저/,
  /개인정보\s*처리방침|저작권|All rights reserved/i,
  /^\s*(홈|메뉴|닫기|이전|다음|목록|인쇄|확대|축소)\s*$/,
  /고객센터|콜센터 운영시간/,
  // 표의 summary 속성("구분, 세부자격요건에 대한 정보 제공")이 평문으로 흘러나온다.
  /에 대한 정보\s*제공\s*$/,
  /영역\s*표시/,
  // 표 머리글만 남은 줄. 조건이 아니라 라벨이다.
  /^\s*(세부자격요건|공통신청자격|신청자격|자격요건|구분|자격)\s*$/,
  // 자격이 아니라 절차·링크 안내.
  /청약자격확인|서류제출대상자\s*명단|셀프\s*검증하기/,
  /신청서를\s*잘못\s*작성/,
  /현장접수\s*시\s*혼잡/,

  // 첨부 공고문(PDF) 상용구. LH 표준 모집공고문이라 공고마다 같은 문구가 들어오고,
  // '신청자격'·'입주자격'이라는 낱말이 섞여 있어 조건처럼 보인다. 그대로 두면
  // 2,000자 예산을 이 안내문이 먹고 실제 자격이 밀려난다(실측: 10블록 중 6블록).
  /참고자료로만\s*활용/,
  /착오\s*신청|자격\s*미숙지/,
  /중복선정|대기자\s*명부에서\s*제외/,
  /공급일정은\s*추후/,
  /청약접수는/,
  /서류제출대상자\s*중\s*서류를\s*제출한/,
  // "자세한 건 공고문 본문 [3. 신청자격...]을 보라"는 포인터. 조건이 아니다.
  /세부\s*자격요건은\s*공고문/,

  // 내용 없는 섹션 머리글. PDF를 불릿 단위로 묶으면 제목만 있는 블록이 남는다
  // ("■ 신청자격별 소득·자산 기준"). 조건을 담은 블록은 뒤에 문장이 붙어 있어
  // 이 패턴(끝까지 제목 명사)에 걸리지 않는다.
  /^(?:[■◎▣□●•※]|\d\.)\s*[^.。!?]{0,24}(?:기준|내용|요건|선정방법|신청자격)\s*$/,
];

/**
 * 모든 공고에 똑같이 들어가는 일반 안내문. 자격 문장처럼 보이지만 이 공고만의
 * 조건은 아니다.
 *
 * 왜 구분하나: 이 줄 하나가 92건 전부에 걸려서, "한 줄이라도 뽑혔으면 성공"으로
 * 세면 항상 "성공 92 / 실패 0"이 나온다(실측). 그러면 LH가 페이지를 바꿔 실제
 * 조건이 전부 빠져도 경보가 울리지 않는다.
 */
const GENERIC_PATTERNS: RegExp[] = [
  /^세대주\s*본인\s*\+\s*배우자/,
  /소득\s*계산\s*방법/,
  /사회보장정보시스템을\s*통해\s*검증/,
  /주택소유여부는\s*참고용/,
];

/** 이 공고만의 자격 조건이 하나라도 있는가. 추출 성공 판정에 쓴다. */
export function hasSubstantiveCriteria(lines: string[]): boolean {
  return lines.some((line) => !GENERIC_PATTERNS.some((re) => re.test(line)));
}

/** HTML을 줄 단위 평문으로. 블록 태그는 줄바꿈으로 바꿔 문장이 붙지 않게 한다. */
export function htmlToLines(html: string): string[] {
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|td|th)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const decoded = stripped
    .replace(/&nbsp;/g, ' ')
    .replace(/&middot;/g, '·')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    // &amp;는 마지막에 — 먼저 풀면 다른 엔티티를 두 번 해석한다.
    .replace(/&amp;/g, '&');

  return decoded
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/**
 * 평문 줄 목록에서 자격 문장만 고른다.
 *
 * HTML과 PDF가 같은 판정을 쓰도록 줄 선별만 떼어 놓았다. LH가 상세 페이지를
 * 클라이언트 렌더링으로 바꾼 뒤로 자격이 첨부 공고문에만 남는 공고가 생겼고
 * (실측 2026-12-09: 접수중 47건 중 19건), 그쪽은 PDF에서 줄을 얻어 온다.
 * 패턴을 두 군데 두면 한쪽만 고치는 일이 반드시 생긴다.
 */
export function pickCriteriaLines(
  lines: string[],
  options: { maxLine?: number } = {},
): string[] {
  // PDF는 불릿 한 덩어리가 HTML 한 줄보다 길다. 상한을 호출부가 올릴 수 있게 둔다.
  const maxLine = options.maxLine ?? MAX_LINE;
  const picked: string[] = [];
  const seen = new Set<string>();
  let total = 0;

  for (const line of lines) {
    if (line.length < MIN_LINE || line.length > maxLine) continue;
    if (NOISE_PATTERNS.some((re) => re.test(line))) continue;
    if (!CRITERIA_PATTERNS.some((re) => re.test(line))) continue;

    // 앞부분이 같으면 같은 문장으로 본다 — 같은 표가 여러 번 반복된다.
    const key = line.slice(0, 60);
    if (seen.has(key)) continue;
    seen.add(key);

    if (total + line.length > MAX_CRITERIA_CHARS) break;
    picked.push(line);
    total += line.length;
  }

  return picked;
}

/**
 * 상세 페이지 HTML에서 자격 문장만 뽑는다.
 * 추출할 게 없으면 빈 배열 — 호출부가 그 사실을 보고해야 한다.
 */
export function extractCriteria(html: string): string[] {
  return pickCriteriaLines(htmlToLines(html));
}

/**
 * content에 붙일 블록. 추출이 없으면 null — 호출부가 안내문으로 대체한다.
 *
 * 일반 안내문만 뽑힌 경우도 null이다. 영구임대·국민임대·행복주택 공고는 자격을
 * 상세 페이지에 싣지 않고 첨부 공고문에만 둔다(실측: 92건 중 32건). 그 경우
 * 공통 안내문 한 줄을 [신청자격]으로 붙이면 답변에 노이즈만 늘고, 사용자는
 * 자격을 확인했다고 오해한다. 차라리 "첨부 공고문을 보라"는 안내가 정확하다.
 */
export function buildCriteriaBlock(html: string): string | null {
  return buildCriteriaBlockFromLines(extractCriteria(html), '공고 상세 페이지');
}

/**
 * 고른 줄로 content에 붙일 블록을 만든다. 출처를 본문에 적어 두면, 사용자도
 * 답변에서 이 자격이 어디서 온 요약인지 알 수 있다.
 */
export function buildCriteriaBlockFromLines(
  lines: string[],
  sourceLabel: string,
): string | null {
  if (lines.length === 0) return null;
  if (!hasSubstantiveCriteria(lines)) return null;
  return [`[신청자격] (${sourceLabel}에서 추출)`, ...lines.map((l) => `- ${l}`)].join('\n');
}
