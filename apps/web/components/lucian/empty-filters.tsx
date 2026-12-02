// Lucian UX/UI Prompt #092 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#092
'use client';

import { useEffect, useState } from 'react';
import './empty-filters.css';

export type DroppableFilter = {
  /** 내부 식별자 */
  key: string;
  /** 버튼에 취소선으로 보여 줄 이름 */
  label: string;
};

/**
 * 받침을 보고 조사를 고른다 — 원본의 jo()를 그대로 옮겼다.
 * (정책이 / 지원금이 · 서울과 / 경기와)
 */
function particle(word: string, withJong: string, withoutJong: string, rieul = false) {
  const code = word.charCodeAt(word.length - 1) - 0xac00;
  if (code < 0 || code > 11171) return `${withJong}(${withoutJong})`;
  const jong = code % 28;
  return jong === 0 || (rieul && jong === 8) ? withoutJong : withJong;
}

/**
 * 필터를 풀어 주는 빈 검색 결과.
 *
 * 결과가 0건일 때, 지금 걸려 있는 필터를 하나씩 뺐을 때 몇 건이 나오는지
 * 실제로 세어 보고(`countWithout`), 많이 나오는 순서로 최대 두 개를
 * "〈필터〉 빼면 N건" 버튼으로 보여 준다. 누르면 그 필터만 풀린다.
 *
 * 원본(#092)은 데이터가 카드 안 배열이라 즉시 셀 수 있었다. 우리는 서버
 * 조회라서 `countWithout`이 비동기다 — 세는 동안에는 제안 자리를 비워 두고,
 * 0건인 제안은 버린다.
 */
export function EmptyWithFilters({
  active,
  subject,
  countWithout,
  onDrop,
}: {
  /** 지금 걸려 있는 필터 — 순서가 동점일 때의 우선순위가 된다. */
  active: DroppableFilter[];
  /** "조건에 맞는 ○○이 없어요"의 ○○ */
  subject: string;
  /** 그 필터를 뺐을 때의 건수 */
  countWithout: (key: string) => Promise<number>;
  onDrop: (key: string) => void;
}) {
  const [options, setOptions] = useState<{ key: string; label: string; n: number }[]>([]);
  const signature = active.map((f) => f.key).join('|');

  useEffect(() => {
    let alive = true;
    if (!active.length) {
      setOptions([]);
      return;
    }
    setOptions([]);
    void Promise.all(
      active.map(async (f) => ({ ...f, n: await countWithout(f.key).catch(() => 0) })),
    ).then((res) => {
      if (!alive) return;
      // 결과가 나오는 제안만, 많이 나오는 순서로 두 개까지.
      setOptions(
        res
          .filter((o) => o.n > 0)
          .sort((a, b) => b.n - a.n)
          .slice(0, 2),
      );
    });
    return () => {
      alive = false;
    };
    // countWithout은 매 렌더 새로 만들어지므로 필터 구성만 의존성으로 둔다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  return (
    <div className="ux u092-none">
      <div className="u092-art" aria-hidden="true">
        <svg viewBox="0 0 150 92">
          <path className="u092-shelf" d="M8 30h134M8 56h134M8 82h134" />
          <g className="u092-lens">
            <circle cx="34" cy="38" r="20" />
            <path className="gl" d="M24 30a12 12 0 0 1 8-5" />
            <path d="M48 52l14 14" />
          </g>
        </svg>
      </div>

      {options.length ? (
        <>
          <p className="u092-nt">
            조건에 맞는 {subject}
            {particle(subject, '이', '가')} 없어요
          </p>
          <p className="u092-ns">필터를 하나만 빼도 결과가 나와요</p>
          <div className="u092-sgs">
            {options.map((o, i) => (
              <button
                key={o.key}
                type="button"
                className="u092-sg"
                style={{ ['--i' as string]: i }}
                aria-label={`${o.label} 필터를 빼면 ${o.n}건`}
                onClick={() => onDrop(o.key)}
              >
                <s>{o.label}</s>
                <span>
                  빼면 <b>{o.n.toLocaleString()}건</b>
                </span>
                <svg viewBox="0 0 15 15" aria-hidden="true">
                  <path d="M3 7.5h9M8.5 4l3.5 3.5L8.5 11" />
                </svg>
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          <p className="u092-nt">조건에 맞는 {subject}이 없어요</p>
          <p className="u092-ns">검색어를 바꾸거나 필터를 조정해 보세요</p>
        </>
      )}
    </div>
  );
}
