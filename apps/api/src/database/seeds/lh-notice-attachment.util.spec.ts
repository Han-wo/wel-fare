import { describe, expect, it } from '@jest/globals';
import { findNoticePdf } from './lh-notice-attachment.util';
import { pdfDownloadUrl } from './lh-notice-attachment.util';

/**
 * 첨부 공고문 PDF 선별.
 *
 * LH 상세 페이지가 클라이언트 렌더링으로 바뀐 뒤, 영구임대·국민임대·행복주택
 * 공고는 자격을 HTML에 싣지 않는다(실측: 접수중 47건 중 19건). 그 19건 전부
 * 공고문 PDF가 첨부돼 있어서, 어느 첨부가 공고문 본문인지 고르는 게 핵심이다.
 * 양식·동의서를 집으면 자격이 아니라 제출 서류 목록이 들어온다.
 */

// 실제 마크업 형태(의왕월암 행복주택 공고 실측).
const html = `
  <div class="bbsV_atchmnfl"><dl><dt>공고문</dt><dd><ul>
    <li><a href="javascript:fileDownLoad('69558845');">의왕월암A-1,A-3블록신혼희망타운행복주택공고문.hwpx</a></li>
    <li><a href="javascript:fileDownLoad('69558849');">의왕월암A-1,A-3블록신혼희망타운행복주택공고문.pdf</a></li>
    <li><a href="javascript:fileDownLoad('69560360');">의왕월암A1_A3블록신혼희망타운행복주택팸플릿.pdf</a></li>
    <li><a href="javascript:fileDownLoad('69558921');">별첨1.(필수)개인정보수집이용및제3자제공동의서등.hwp</a></li>
    <li><a href="javascript:fileDownLoad('69558922');">별첨4.위임장(양식).hwp</a></li>
  </ul></dd></dl></div>
`;

describe('findNoticePdf', () => {
  it('공고문 본문 PDF를 고른다', () => {
    expect(findNoticePdf(html)).toEqual({
      fileId: '69558849',
      fileName: '의왕월암A-1,A-3블록신혼희망타운행복주택공고문.pdf',
    });
  });

  it('HWP는 고르지 않는다 — PDF만 파싱한다', () => {
    const found = findNoticePdf(html);
    expect(found?.fileName.endsWith('.pdf')).toBe(true);
  });

  it('팸플릿·양식은 고르지 않는다', () => {
    const found = findNoticePdf(html);
    expect(found?.fileName).not.toMatch(/팸플릿|양식|별첨/);
  });

  it("파일명에 '공고'가 없어도 양식이 아니면 쓴다", () => {
    // 지역마다 파일명 규칙이 달라서 '공고문'이 안 붙는 경우가 있다.
    const other = `<a href="javascript:fileDownLoad('111');">하남풍산3단지_모집안내.pdf</a>`;
    expect(findNoticePdf(other)).toEqual({
      fileId: '111',
      fileName: '하남풍산3단지_모집안내.pdf',
    });
  });

  it('양식 PDF만 있으면 null — 자격이 아니라 제출 서류다', () => {
    const only = `<a href="javascript:fileDownLoad('222');">별첨2.세대구성확인서.pdf</a>`;
    expect(findNoticePdf(only)).toBeNull();
  });

  it('PDF 첨부가 없으면 null', () => {
    const noPdf = `<a href="javascript:fileDownLoad('333');">공고문.hwp</a>`;
    expect(findNoticePdf(noPdf)).toBeNull();
  });

  it('첨부 블록이 아예 없으면 null', () => {
    expect(findNoticePdf('<html><body>내용 없음</body></html>')).toBeNull();
  });
});

describe('pdfDownloadUrl', () => {
  it('fileId로 lhFile.do 다운로드 주소를 만든다', () => {
    expect(pdfDownloadUrl('69558849')).toBe(
      'https://apply.lh.or.kr/lhapply/lhFile.do?fileid=69558849',
    );
  });
});
