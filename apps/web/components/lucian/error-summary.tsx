// Lucian UX/UI Prompt #244 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#244
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import './error-summary.css';

export type SummaryItem = { key: string; label: string };

/**
 * 틀린 칸으로 데려가는 폼 검증.
 *
 * 제출했을 때 틀린 항목을 요약으로 펼치고, 해당 칸들을 흔든 뒤 첫 번째 칸까지
 * 부드럽게 스크롤해 커서를 놓는다. 요약의 항목을 누르면 그 칸으로 바로 간다.
 * 고친 항목은 목록에서 지우지 않고 줄을 그어, 남은 개수가 줄어드는 게 보인다.
 *
 * 원본(#244)과 다른 점: 스크롤 대상이 카드 안의 상자가 아니라 창(window)이다.
 */
export function useErrorSummary() {
  const fields = useRef(new Map<string, HTMLElement>());
  const [items, setItems] = useState<SummaryItem[]>([]);
  const raf = useRef<number>(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /** 각 필드 묶음에 달아 두는 ref — 흔들기·스크롤 대상이 된다. */
  const bind = useCallback(
    (key: string) => (el: HTMLElement | null) => {
      if (el) fields.current.set(key, el);
      else fields.current.delete(key);
    },
    [],
  );

  const reduced = () =>
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /** 그 칸이 보이는 곳까지 부드럽게 올라간 뒤 커서를 놓는다. */
  const goTo = useCallback((key: string) => {
    const el = fields.current.get(key);
    if (!el) return;

    const focus = () => {
      const target =
        el.querySelector<HTMLElement>('input,select,textarea,[role="radio"],button') ?? el;
      target.focus({ preventScroll: true });
    };

    const y = Math.max(0, el.getBoundingClientRect().top + window.scrollY - 90);
    const y0 = window.scrollY;
    const ms = reduced() ? 0 : 520;
    if (!ms) {
      window.scrollTo(0, y);
      focus();
      return;
    }

    const t0 = performance.now();
    cancelAnimationFrame(raf.current);
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms);
      const e = 1 - Math.pow(1 - k, 3);
      window.scrollTo(0, y0 + (y - y0) * e);
      if (k < 1) raf.current = requestAnimationFrame(step);
      else focus();
    };
    raf.current = requestAnimationFrame(step);
  }, []);

  /** 원본과 같은 방식: 클래스를 뗀 뒤 리플로를 강제해 흔들림을 다시 켠다. */
  const shake = (key: string) => {
    const el = fields.current.get(key);
    if (!el) return;
    el.classList.remove('is-shake');
    void el.offsetWidth;
    el.classList.add('is-shake');
  };

  /** 제출이 막혔을 때 호출한다. 틀린 항목 전체를 순서대로 넘긴다. */
  const report = useCallback(
    (list: SummaryItem[]) => {
      setItems(list);
      list.forEach((it) => shake(it.key));
      if (!list.length) return;
      // 요약이 펼쳐진 뒤에 데려간다.
      clearTimeout(timer.current);
      timer.current = setTimeout(() => goTo(list[0].key), reduced() ? 0 : 200);
    },
    [goTo],
  );

  const clear = useCallback(() => setItems([]), []);

  // 스크롤 애니메이션과 대기 중인 이동은 언마운트 때 반드시 끊는다.
  useEffect(
    () => () => {
      cancelAnimationFrame(raf.current);
      clearTimeout(timer.current);
    },
    [],
  );

  return { bind, items, report, clear, goTo };
}

/**
 * 요약 패널. `remaining`에 아직 틀린 키를 넘기면 고친 항목에 줄이 그어진다.
 */
export function ErrorSummary({
  items,
  remaining,
  onJump,
}: {
  items: SummaryItem[];
  remaining: Set<string>;
  onJump: (key: string) => void;
}) {
  const left = items.filter((it) => remaining.has(it.key)).length;

  return (
    <div
      className={`ux u244-sm${items.length ? ' is-err' : ''}`}
      role="alert"
      // 접혀 있을 때도 노드는 남는다(원본과 같다). 다만 "0개 항목을 확인해
      // 주세요"가 읽히지 않도록 접힌 동안은 보조기기에서 숨긴다.
      aria-hidden={items.length ? undefined : true}
    >
      <div>
        <div className="u244-sb">
          <b>
            <i aria-hidden="true">!</i>
            <span>{left}개 항목을 확인해 주세요</span>
          </b>
          <ul>
            {items.map((it) => (
              <li key={it.key} className={remaining.has(it.key) ? undefined : 'is-fixed'}>
                <button type="button" onClick={() => onJump(it.key)}>
                  {it.label}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
