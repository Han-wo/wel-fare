/**
 * 시도(광역자치단체) 법정동 코드.
 *
 * 왜 코드가 하나로 안 끝나는가 — 2023~2026 개편으로 광역단체 세 곳의 코드가
 * 바뀌었는데, 상류 데이터가 소스마다 신·구 코드를 섞어서 준다.
 *
 * 실측(2026-12-09, policies 테이블):
 *   youth_center  → 12: 1,363건 / 51: 831건 / 52: 939건   (개편 후 코드)
 *   local_bokjiro → 42:   418건 / 45: 426건 / 46:  19건   (개편 전 코드)
 *
 * 그래서 사용자 코드를 한 가지로만 비교하면 자기 지역 정책의 절반을 못 본다.
 * 광주는 더 심해서, 구 코드 29로 매칭되는 정책이 0건이었다 — 1,363건 전부
 * 통합 코드 12에 있다. 지역 비교는 반드시 expandSidoCodes()를 거쳐야 한다.
 */

/** 코드 → 현행 표시명. 구 코드도 현행 명칭으로 보여준다(42·51 모두 강원특별자치도). */
export const SIDO_CODES: Record<string, string> = {
  '11': '서울특별시',
  '12': '전남광주통합특별시',
  '26': '부산광역시',
  '27': '대구광역시',
  '28': '인천광역시',
  '29': '광주광역시',
  '30': '대전광역시',
  '31': '울산광역시',
  '36': '세종특별자치시',
  '41': '경기도',
  '42': '강원특별자치도', // 개편 전 코드 — 표시명은 현행으로
  '43': '충청북도',
  '44': '충청남도',
  '45': '전북특별자치도', // 개편 전 코드 — 표시명은 현행으로
  '46': '전라남도',
  '47': '경상북도',
  '48': '경상남도',
  '50': '제주특별자치도',
  '51': '강원특별자치도',
  '52': '전북특별자치도',
};

/**
 * 가입·프로필·필터 드롭다운이 쓰는 목록. 사람이 자기 지역을 고르는 단위라서
 * 광주와 전남은 통합(12) 전 단위로 따로 둔다 — 통합 정책은 코드 확장이 붙여준다.
 * 강원·전북은 현행 코드(51·52)로 저장해 구 코드가 더 퍼지지 않게 한다.
 */
export const SIDO_UI_CHOICES: ReadonlyArray<{ code: string; name: string }> = [
  { code: '11', name: '서울특별시' },
  { code: '26', name: '부산광역시' },
  { code: '27', name: '대구광역시' },
  { code: '28', name: '인천광역시' },
  { code: '29', name: '광주광역시' },
  { code: '30', name: '대전광역시' },
  { code: '31', name: '울산광역시' },
  { code: '36', name: '세종특별자치시' },
  { code: '41', name: '경기도' },
  { code: '51', name: '강원특별자치도' },
  { code: '43', name: '충청북도' },
  { code: '44', name: '충청남도' },
  { code: '52', name: '전북특별자치도' },
  { code: '46', name: '전라남도' },
  { code: '47', name: '경상북도' },
  { code: '48', name: '경상남도' },
  { code: '50', name: '제주특별자치도' },
];

/**
 * 같은 지역을 뜻하는 코드 묶음. 비대칭인 곳이 있어 명시적으로 적는다.
 *
 * 광주(29)와 전남(46)은 서로 다른 지역이 12로 통합된 관계다. 그래서
 * 29 → [29, 12], 46 → [46, 12]로 통합 정책까지 보여주되 29와 46을 서로
 * 섞지는 않는다. 광주 사용자에게 전남 전용 정책을 내보내면 안 된다.
 * 반대로 12로 저장된 사용자는 양쪽 구 코드를 모두 포함한다.
 */
const SIDO_CODE_ALIASES: Record<string, readonly string[]> = {
  '12': ['12', '29', '46'],
  '29': ['29', '12'],
  '42': ['42', '51'],
  '45': ['45', '52'],
  '46': ['46', '12'],
  '51': ['51', '42'],
  '52': ['52', '45'],
};

/** 명칭 → 대표 코드. 개편 전 명칭도 현행 코드로 수렴시킨다. */
const SIDO_CODE_BY_NAME: Record<string, string> = {
  서울특별시: '11',
  전남광주통합특별시: '12',
  부산광역시: '26',
  대구광역시: '27',
  인천광역시: '28',
  광주광역시: '29',
  대전광역시: '30',
  울산광역시: '31',
  세종특별자치시: '36',
  경기도: '41',
  강원특별자치도: '51',
  강원도: '51', // 개편 전 명칭
  충청북도: '43',
  충청남도: '44',
  전북특별자치도: '52',
  전라북도: '52', // 개편 전 명칭
  전라남도: '46',
  경상북도: '47',
  경상남도: '48',
  제주특별자치도: '50',
};

/**
 * 좁은 화면·칩·추천 질문에 쓰는 짧은 명칭. 구 코드도 현행 지역을 가리킨다.
 */
const SIDO_SHORT_NAMES: Record<string, string> = {
  '11': '서울',
  '12': '전남광주',
  '26': '부산',
  '27': '대구',
  '28': '인천',
  '29': '광주',
  '30': '대전',
  '31': '울산',
  '36': '세종',
  '41': '경기',
  '42': '강원',
  '43': '충북',
  '44': '충남',
  '45': '전북',
  '46': '전남',
  '47': '경북',
  '48': '경남',
  '50': '제주',
  '51': '강원',
  '52': '전북',
};

export function getSidoShortName(code: string | null | undefined): string | undefined {
  if (!code) return undefined;
  return SIDO_SHORT_NAMES[code.trim()];
}

/**
 * 그래프·적재에 쓸 대표 코드. 개편 전 코드를 현행 코드로 수렴시켜 Region 노드가
 * 지역당 하나만 생기게 한다(42→51, 45→52).
 *
 * 광주(29)·전남(46)은 12로 수렴시키지 않는다. 둘은 통합 전 서로 다른 지역이고,
 * 사용자도 그 단위로 자신을 식별한다. 통합 정책과의 연결은 expandSidoCodes()가 맡는다.
 */
const CANONICAL_SIDO_CODES: Record<string, string> = { '42': '51', '45': '52' };

export function canonicalSidoCode(code: string | null | undefined): string {
  const trimmed = (code ?? '').trim();
  if (!trimmed) return '';
  return CANONICAL_SIDO_CODES[trimmed] ?? trimmed;
}

export function getSidoName(code: string): string {
  return SIDO_CODES[code] ?? '알 수 없음';
}

export function getSidoCode(name: string): string | undefined {
  return SIDO_CODE_BY_NAME[name.trim()];
}

/**
 * 소관기관명 앞머리에서 시도 코드를 뽑는다.
 *
 * gov24(보조금24)는 지역 코드를 따로 주지 않고 소관기관명으로만 알려준다 —
 * "부산광역시 / 주택정책과", "강원특별자치도 태백시 / 예산정책과" 같은 식이다.
 * 그래서 이름 앞머리를 보고 시도를 판정한다. 가장 긴 이름부터 맞춰야
 * "전남광주통합특별시"가 "전라남도"보다 먼저 걸린다.
 *
 * 중앙부처("보건복지부")나 시도명이 안 붙은 공공기관("기술보증기금",
 * "용산구시설관리공단")이면 undefined를 돌려준다 — 호출부가 전국으로 다룬다.
 * 지역을 모르는 것과 전국인 것을 여기서 구분하지는 않는다.
 */
const SIDO_NAMES_LONGEST_FIRST = Object.keys(SIDO_CODE_BY_NAME).sort(
  (a, b) => b.length - a.length,
);

/**
 * 공식 명칭이 안 붙는 지방 공기업용 짧은 이름 — "부산시설공단", "인천교통공사",
 * "전남신용보증재단"처럼 시도명을 줄여 쓰는 기관이 많다.
 */
const SIDO_SHORT_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['서울', '11'], ['부산', '26'], ['대구', '27'], ['인천', '28'],
  ['광주', '29'], ['대전', '30'], ['울산', '31'], ['세종', '36'],
  ['경기', '41'], ['강원', '51'], ['충북', '43'], ['충남', '44'],
  ['전북', '52'], ['전남', '46'], ['경북', '47'], ['경남', '48'],
  ['제주', '50'],
];

/**
 * 짧은 이름 매칭을 건너뛸 기관. 지역명으로 시작하지만 사업은 전국인 곳들이다
 * — "서울올림픽기념국민체육진흥공단", "인천국제공항공사"가 대표적이다.
 *
 * 이쪽은 과소 포함이 과다 포함보다 나쁘다. 받을 수 있는 복지가 안 보이는 건
 * 실질적 손해지만, 엉뚱한 게 하나 더 보이는 건 소음일 뿐이다. 그래서
 * 애매하면 지역을 붙이지 않고 전국으로 남긴다.
 */
const NATIONWIDE_ORG_MARKERS = /국민|국제|한국|대한/;

export function sidoCodeFromOrgName(
  name: string | null | undefined,
): string | undefined {
  const trimmed = name?.trim();
  if (!trimmed) return undefined;

  const full = SIDO_NAMES_LONGEST_FIRST.find((sido) => trimmed.startsWith(sido));
  if (full) return SIDO_CODE_BY_NAME[full];

  if (NATIONWIDE_ORG_MARKERS.test(trimmed)) return undefined;
  const short = SIDO_SHORT_PREFIXES.find(([prefix]) => trimmed.startsWith(prefix));
  return short?.[1];
}

/**
 * 지역 비교에 쓸 코드 목록. 저장된 코드가 개편 전이든 후든 같은 지역의
 * 데이터를 모두 집어오게 한다. 빈 값이면 빈 배열 — 호출부가 "전국"으로 다룬다.
 */
export function expandSidoCodes(code: string | null | undefined): string[] {
  if (!code) return [];
  const trimmed = code.trim();
  if (!trimmed) return [];
  return [...(SIDO_CODE_ALIASES[trimmed] ?? [trimmed])];
}

/** 지역 비교용 시도 명칭 목록(명칭으로 적재된 데이터용). */
export function expandSidoNames(code: string | null | undefined): string[] {
  const names = expandSidoCodes(code)
    .map((c) => SIDO_CODES[c])
    .filter((name): name is string => Boolean(name));
  return [...new Set(names)];
}
