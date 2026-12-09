/**
 * LH 공고의 첨부 공고문(PDF)에서 신청자격을 뽑는다.
 *
 * 왜 필요한가. 자격은 원래 상세 페이지 HTML에도 있었지만, LH가 페이지를
 * 클라이언트 렌더링으로 바꾸면서 일부 공고는 HTML에 자격 문장이 남지 않게 됐다.
 * 실측(2026-12-09): 접수중 47건 중 28건은 HTML에서 뽑혔고, 19건은 한 줄도
 * 안 뽑혔다. 그 19건은 영구임대·국민임대·행복주택처럼 자격을 공고문에만 싣는
 * 유형이다. 사용자에게 가장 중요한 "나 신청 가능해?"가 바로 이 유형이다.
 *
 * 그 19건을 전수 확인한 결과 **19건 모두 공고문 PDF가 첨부돼 있었다**(HWP만
 * 있는 건 0건). 그래서 HWP 파서(바이너리 OLE 포맷) 없이 PDF만으로 격차를
 * 메울 수 있다.
 *
 * 추출 품질도 측정했다. 의왕월암 행복주택 공고문(41쪽, 806KB)에서 앞 8쪽만으로
 * 13,725자가 나왔고 '신청자격' 10회, '무주택' 9회, '소득' 25회, '자산' 15회가
 * 들어 있었다. 1쪽에 이미 핵심 자격이 있다 — 공고문은 앞쪽에 자격을 둔다.
 *
 * 주의: 내려받는 파일은 신뢰할 수 없는 외부 데이터다. 디스크에 쓰지 않고
 * 메모리에서만 파싱하고, 크기·쪽수·시간에 상한을 둔다.
 */

/** 공고문 PDF 다운로드 상한. 이보다 크면 받지 않는다(실측 공고문은 1MB 안쪽). */
export const MAX_PDF_BYTES = 20 * 1024 * 1024;

/**
 * 텍스트를 뽑을 앞쪽 페이지 수. 공고문은 앞부분에 자격을 두고, 뒤쪽은 단지별
 * 호수 목록·평면도라 자격이 없으면서 추출만 느려진다.
 */
export const MAX_PDF_PAGES = 12;

/**
 * 공고문 본문이 아닌 첨부. 자격이 아니라 제출 양식이라 뽑으면 노이즈만 는다.
 * 팸플릿은 홍보물이라 자격 문장이 단편적으로만 들어 있다.
 */
const NON_NOTICE_FILE = /별첨|별표|붙임\s*\d|양식|동의서|위임장|확인서|요구서|신청서|팸플릿|팜플렛|리플렛/;

export interface NoticeAttachment {
  fileId: string;
  fileName: string;
}

/**
 * 상세 페이지 HTML에서 공고문 PDF의 fileId를 찾는다.
 *
 * 마크업은 `<a href="javascript:fileDownLoad('69558849');">파일명.pdf</a>` 꼴이고,
 * 실제 다운로드는 `/lhapply/lhFile.do?fileid=<fileId>`다.
 */
export function findNoticePdf(html: string): NoticeAttachment | null {
  const candidates: NoticeAttachment[] = [];
  const re = /fileDownLoad\(\s*'(\d+)'\s*\)\s*;?\s*"\s*>\s*([^<]+?)\s*</g;
  for (const match of html.matchAll(re)) {
    const fileId = match[1];
    const fileName = match[2].trim();
    if (!/\.pdf$/i.test(fileName)) continue;
    candidates.push({ fileId, fileName });
  }
  if (candidates.length === 0) return null;

  // 공고문 본문을 먼저 고른다. 없으면 남은 PDF 중 첫 번째라도 쓴다 —
  // 파일명 규칙이 지역마다 달라서 '공고문'이 안 들어가는 경우가 있다.
  const main = candidates.find(
    (c) => !NON_NOTICE_FILE.test(c.fileName) && /공고/.test(c.fileName),
  );
  if (main) return main;
  return candidates.find((c) => !NON_NOTICE_FILE.test(c.fileName)) ?? null;
}

export function pdfDownloadUrl(fileId: string): string {
  return `https://apply.lh.or.kr/lhapply/lhFile.do?fileid=${encodeURIComponent(fileId)}`;
}

/**
 * PDF 줄을 불릿 단위로 다시 묶는다.
 *
 * 왜 필요한가. PDF의 줄은 문장이 아니라 **시각적 줄**이다. 그래서 그대로 쓰면
 * 조건이 중간에서 잘린다 — 실측으로 "혼인기간 포함) 이내인 사람"처럼 앞이
 * 날아간 조각과 "무주택∙소득∙" 같은 표 머리글 파편이 섞여 들어왔다. 잘린
 * 조건은 없는 것보다 나쁘다. 사용자가 자기 자격을 잘못 읽는다.
 *
 * 공고문은 불릿으로 구조화돼 있다(•, ■, ◎, ※, ➀, "1)", "3."). 그래서 불릿으로
 * 시작하는 줄에서만 끊고, 나머지는 앞 블록에 이어 붙인다.
 */
const BULLET_START =
  /^\s*(?:[•▪◦○●■□◎◇◆※☞⇒☑√]|[➀-➿]|[①-⑳]|[㉮-㉾]|\(?\d{1,2}[).]|\d\.\s|[-–—]\s)/;

/** 한 블록 상한. 불릿이 없는 긴 표가 통째로 붙는 걸 막는다. */
const MAX_BLOCK = 400;

export function reflowPdfLines(lines: string[]): string[] {
  const blocks: string[] = [];
  let current = '';

  const flush = () => {
    const block = current.replace(/\s+/g, ' ').trim();
    if (block) blocks.push(block);
    current = '';
  };

  for (const line of lines) {
    if (BULLET_START.test(line) || current.length >= MAX_BLOCK) {
      flush();
      current = line;
      continue;
    }
    current = current ? `${current} ${line}` : line;
  }
  flush();

  // 표 머리글 파편 제거. 공백 없이 구분자만으로 이어진 짧은 토막은 조건이
  // 아니라 열 이름이다("무주택∙소득∙", "소득·자산").
  return blocks.filter((b) => !(b.length < 14 && !/\s/.test(b)));
}

/**
 * PDF 바이트에서 앞쪽 페이지의 평문 줄을 뽑는다.
 *
 * pdfjs는 텍스트를 조각(item) 단위로 주고 줄바꿈을 hasEOL로 표시한다. 줄 구조를
 * 살려야 자격 문장 판정이 HTML 경로와 같은 방식으로 돌아간다 — 전부 한 줄로
 * 이어 붙이면 길이 상한(300자)에 걸려 모든 줄이 버려진다.
 */
export async function pdfToLines(
  bytes: Uint8Array,
  maxPages = MAX_PDF_PAGES,
): Promise<string[]> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // destroy()는 로딩 태스크에 있다. 워커를 반드시 닫아야 프로세스가 매달리지 않는다.
  const task = getDocument({
    data: bytes,
    // 외부 파일이다. 폰트·XFA 같은 부가 기능은 끄고 텍스트만 읽는다.
    useSystemFonts: false,
    disableFontFace: true,
  });
  const doc = await task.promise;

  try {
    const lines: string[] = [];
    const pages = Math.min(doc.numPages, maxPages);
    for (let p = 1; p <= pages; p++) {
      const page = await doc.getPage(p);
      try {
        const content = await page.getTextContent();
        let current = '';
        for (const item of content.items) {
          if (!('str' in item)) continue;
          const piece = item as { str: string; hasEOL?: boolean };
          current += piece.str;
          if (piece.hasEOL) {
            const line = current.replace(/\s+/g, ' ').trim();
            if (line) lines.push(line);
            current = '';
          }
        }
        const tail = current.replace(/\s+/g, ' ').trim();
        if (tail) lines.push(tail);
      } finally {
        page.cleanup();
      }
    }
    return lines;
  } finally {
    await task.destroy();
  }
}
