// Lucian UX/UI Prompt #062 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#062
'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { api, persistAccessToken } from '../../../lib/api';
import { useUserStore } from '../../../store/user.store';
import { BrandMark } from '../../../components/brand-mark';
import '../../../components/lucian/login-card.css';

const schema = z.object({
  email: z.string().email('올바른 이메일을 입력하세요'),
  password: z.string().min(6, '비밀번호는 6자 이상이어야 합니다'),
});

type FormData = z.infer<typeof schema>;

/** 제출 버튼의 모양 단계 — idle(알약) → busy(동그라미·회전) → ok(체크). */
type Phase = 'idle' | 'busy' | 'ok';

export default function LoginPage() {
  const router = useRouter();
  const setAuth = useUserStore((s) => s.setAuth);
  const [showPw, setShowPw] = useState(false);
  const [capsOn, setCapsOn] = useState(false);
  const [serverError, setServerError] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const rootRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<FormData>({ resolver: zodResolver(schema) });

  // 흔들림은 애니메이션이 끝나면 클래스를 떼야 다음에 다시 재생된다.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onEnd = (e: AnimationEvent) => {
      if (e.target === el) el.classList.remove('shake');
    };
    el.addEventListener('animationend', onEnd);
    return () => el.removeEventListener('animationend', onEnd);
  }, []);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  /** 원본과 같은 방식: 클래스를 뗀 뒤 리플로를 한 번 강제해 애니메이션을 다시 켠다. */
  const shake = () => {
    const el = rootRef.current;
    if (!el) return;
    el.classList.remove('shake');
    void el.offsetWidth;
    el.classList.add('shake');
  };

  const onSubmit = async (data: FormData) => {
    if (phase !== 'idle') return;
    setServerError('');
    setPhase('busy');
    try {
      const res = await api<{
        accessToken: string;
        user: { id: string; name: string; role: string };
      }>('/auth/login', { method: 'POST', body: data });
      persistAccessToken(res.accessToken);
      setAuth(res.accessToken, res.user.id, res.user.name, res.user.role);
      // 체크가 그려지는 시간(0.1s 지연 + 0.4s)을 보여 준 뒤 이동한다.
      setPhase('ok');
      timerRef.current = setTimeout(
        () => router.push(res.user.role === 'ADMIN' ? '/admin' : '/chat'),
        650,
      );
    } catch {
      setPhase('idle');
      setServerError('이메일 또는 비밀번호가 올바르지 않습니다.');
      shake();
    }
  };

  const pwMessage = errors.password?.message ?? serverError;

  return (
    <div
      className="auth-shell-responsive"
      style={{
        display: 'grid',
        gridTemplateColumns: '1fr 1fr',
        minHeight: '100vh',
        background: 'var(--bg-canvas)',
      }}
    >
      <div
        className="auth-side-responsive"
        style={{
          background: 'var(--text-primary)',
          color: 'var(--blue-25)',
          padding: 48,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
        }}
      >
        <Link href="/" style={{ textDecoration: 'none', color: 'var(--blue-25)' }}>
          <div className="brand-lockup" style={{ color: 'var(--blue-25)' }}>
            <BrandMark />
            welFareAI
          </div>
        </Link>

        <div>
          <p
            style={{
              fontSize: 28,
              lineHeight: 1.35,
              fontWeight: 500,
              letterSpacing: '-0.02em',
              margin: 0,
              color: 'var(--blue-25)',
            }}
          >
            &ldquo;복지 정보는 흩어져 있고, 신청 조건은 늘 복잡합니다. 질문 한 번에 필요한 답만
            받아보세요.&rdquo;
          </p>
          <p style={{ marginTop: 20, fontSize: 13, color: 'rgba(242, 248, 254, 0.6)' }}>
            welFareAI · AI 복지 컨시어지
          </p>
        </div>
      </div>

      <div
        className="auth-form-panel-responsive"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 48,
        }}
      >
        <div className="auth-form-width-responsive" style={{ width: '100%', maxWidth: 380 }}>
          <div className="ux u062" ref={rootRef}>
            <form className="u062-pane" onSubmit={handleSubmit(onSubmit)} noValidate>
              <h1>다시 오신 것을 환영합니다</h1>
              <p>계정으로 로그인하여 대화를 이어가세요.</p>

              <div className={`u062-f${errors.email ? ' bad' : ''}`}>
                <label htmlFor="login-email">이메일</label>
                <div className="u062-box">
                  <input
                    id="login-email"
                    {...register('email')}
                    type="email"
                    placeholder="you@example.com"
                    autoComplete="email"
                    aria-describedby="login-email-err"
                    aria-invalid={errors.email ? true : undefined}
                  />
                </div>
                <div className="u062-err">
                  <span id="login-email-err" role="alert">
                    {errors.email?.message}
                  </span>
                </div>
              </div>

              <div className={`u062-f${pwMessage ? ' bad' : ''}`}>
                <label htmlFor="login-pw">비밀번호</label>
                <span className={`u062-caps${capsOn ? ' on' : ''}`} aria-live="polite">
                  Caps Lock 켜짐
                </span>
                <div className="u062-box">
                  <input
                    id="login-pw"
                    {...register('password', {
                      onChange: () => setServerError(''),
                    })}
                    type={showPw ? 'text' : 'password'}
                    placeholder="비밀번호 입력"
                    autoComplete="current-password"
                    aria-describedby="login-pw-err"
                    aria-invalid={pwMessage ? true : undefined}
                    onKeyUp={(e) => {
                      if (e.getModifierState) setCapsOn(e.getModifierState('CapsLock'));
                    }}
                  />
                  <button
                    className="u062-eye"
                    type="button"
                    aria-pressed={showPw}
                    aria-label={showPw ? '비밀번호 숨기기' : '비밀번호 보기'}
                    onClick={() => setShowPw((v) => !v)}
                  >
                    <svg viewBox="0 0 24 24">
                      <g className="u062-lid">
                        <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
                        <circle cx="12" cy="12" r="3" />
                      </g>
                      <path className="u062-slash" d="M4 4l16 16" />
                    </svg>
                  </button>
                </div>
                <div className="u062-err">
                  <span id="login-pw-err" role="alert">
                    {pwMessage}
                  </span>
                </div>
              </div>

              <button
                className={`u062-go${phase === 'idle' ? '' : ` ${phase}`}`}
                type="submit"
                aria-busy={phase === 'busy'}
                aria-label={
                  phase === 'busy' ? '확인하는 중' : phase === 'ok' ? '로그인 성공' : undefined
                }
              >
                <span>로그인</span>
                <i aria-hidden="true" />
                <svg viewBox="0 0 26 26" aria-hidden="true">
                  <path d="M6 13.5l4.5 4.5L20 8.5" />
                </svg>
              </button>
            </form>
          </div>

          <p className="ux u062-foot">
            계정이 없으신가요? <Link href="/register">무료 회원가입</Link>
          </p>
        </div>
      </div>
    </div>
  );
}
