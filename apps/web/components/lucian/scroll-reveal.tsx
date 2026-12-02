// Lucian UX/UI Prompt #251 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#251
'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import './scroll-reveal.css';

/**
 * 스크롤하면 차례로 떠오르는 등장 모션.
 *
 * 자손 중 `data-rv`가 붙은 요소를 관찰해서, 화면에 들어오면 `is-in`을 켜고
 * 아래로 다시 빠져나가면 꺼서 다음에 처음부터 다시 재생한다. 켜고 끄는
 * 기준(threshold 0.18, "위로 되돌아갔을 때만 해제")은 원본 그대로다.
 *
 * 원본(#251)과 다른 점: 관찰 루트가 카드 안의 스크롤 상자가 아니라 뷰포트다.
 * 실제 페이지 섹션에 쓰기 때문이다.
 *
 * `rescanKey`가 바뀌면 다시 훑는다 — 목록처럼 자손이 나중에 늘어나는 자리용.
 */
export function ScrollReveal({
  children,
  rescanKey,
  className,
}: {
  children: ReactNode;
  rescanKey?: string | number;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;

    const targets = Array.from(root.querySelectorAll<HTMLElement>('[data-rv]'));
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // 동작 줄이기 설정이거나 관찰자를 못 쓰면 전부 최종 상태로 둔다.
    if (reduced || !('IntersectionObserver' in window)) {
      targets.forEach((el) => el.classList.add('is-in'));
      return;
    }

    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add('is-in');
          } else if (e.rootBounds && e.boundingClientRect.top > e.rootBounds.bottom - 1) {
            // 아래로 빠져나갔을 때만 해제한다. 위로 스크롤해 지나간 섹션은
            // 켜진 채로 둬야 다시 올라갈 때 글자가 사라지지 않는다.
            e.target.classList.remove('is-in');
          }
        });
      },
      { threshold: 0.18 },
    );

    targets.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [rescanKey]);

  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}
