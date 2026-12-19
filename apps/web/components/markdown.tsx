'use client';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Components } from 'react-markdown';

const components: Components = {
  h3: ({ children }) => (
    <h3 className="mb-2 mt-5 text-base font-bold text-[var(--text-primary)] first:mt-0">{children}</h3>
  ),
  h4: ({ children }) => (
    <h4 className="mb-1 mt-3 text-sm font-semibold text-[var(--text-secondary)]">{children}</h4>
  ),
  p: ({ children }) => (
    <p className="mb-2 text-sm leading-relaxed text-[var(--text-secondary)] last:mb-0">{children}</p>
  ),
  ul: ({ children }) => <ul className="mb-3 ml-2 space-y-1">{children}</ul>,
  ol: ({ children }) => <ol className="mb-3 ml-4 list-decimal space-y-1">{children}</ol>,
  li: ({ children }) => (
    <li className="flex gap-2 text-sm leading-relaxed text-[var(--text-secondary)]">
      <span className="mt-0.5 shrink-0 text-[var(--accent)]">·</span>
      <span>{children}</span>
    </li>
  ),
  strong: ({ children }) => <strong className="font-semibold text-[var(--text-primary)]">{children}</strong>,
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-[var(--accent)] underline underline-offset-2 transition hover:text-[var(--accent-hover)]"
    >
      {children}
    </a>
  ),
  code: ({ children, className }) => {
    const isBlock = className?.includes('language-');
    if (isBlock) {
      return (
        <code className="my-2 block overflow-x-auto rounded-lg bg-[var(--text-primary)] px-3 py-2 font-mono text-xs text-slate-100">
          {children}
        </code>
      );
    }
    return (
      <code className="rounded bg-[var(--bg-inset)] px-1.5 py-0.5 font-mono text-xs text-[var(--accent-hover)]">
        {children}
      </code>
    );
  },
  blockquote: ({ children }) => (
    <blockquote className="my-3 border-l-2 border-[var(--accent)] pl-4 text-sm italic text-[var(--text-muted)]">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-4 border-[var(--border)]" />,

  // 표 — remark-gfm이 <table>로 파싱해 주지만 스타일이 하나도 없어서
  // 브라우저 기본값으로 그려졌다. 테두리도 셀 여백도 없으니 열이 들러붙어
  // "정보 없음❓확인 필요"처럼 읽힌다. 적격 판정 답변이 조건·내 정보·결과를
  // 표로 내놓기 때문에 이게 그대로 사용자에게 보인다.
  //
  // 가로 스크롤을 감싸 두는 이유: 좁은 화면에서 표가 말풍선을 밀어내
  // 레이아웃 전체가 가로로 터지는 걸 막는다.
  table: ({ children }) => (
    <div className="my-3 w-full overflow-x-auto">
      <table className="w-full border-collapse text-sm">{children}</table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="bg-[var(--bg-inset)] text-[var(--text-primary)]">{children}</thead>
  ),
  tbody: ({ children }) => <tbody>{children}</tbody>,
  tr: ({ children }) => <tr className="border-b border-[var(--border)]">{children}</tr>,
  th: ({ children }) => (
    <th className="whitespace-nowrap border border-[var(--border)] px-3 py-2 text-left align-top font-semibold">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td
      className="border border-[var(--border)] px-3 py-2 align-top text-[var(--text-secondary)]"
      style={{ wordBreak: 'keep-all' }}
    >
      {children}
    </td>
  ),
};

export function MarkdownMessage({ content }: { content: string }) {
  return (
    <div className="prose-chat">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
