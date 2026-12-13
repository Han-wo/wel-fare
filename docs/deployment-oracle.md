# 완전 무료 배포: Oracle Cloud Always Free (단일 호스트)

기준일: 2026-12-13

```
GitHub main
 └─ Oracle Always Free VM → docker compose
      Caddy(HTTPS, 한 도메인)
        ├─ /api/v1/*  → api  (NestJS)
        └─ 나머지      → web  (Next.js standalone)
      + PG + Redis + Qdrant + Neo4j
      도메인: DuckDNS (무료)
```

웹과 API가 같은 출처(origin)라 CORS를 탈 일이 없고, 리프레시 토큰 쿠키
(`SameSite=Lax`)도 그대로 동작한다. 프론트를 다른 도메인에 두면 이 쿠키가
교차 사이트 요청에서 빠지므로 `SameSite=None; Secure`가 필요해진다.

Oracle **Ampere A1 (ARM): 4 OCPU / 24GB RAM / 200GB 디스크 — 영구 무료.** 이 스택 전부를 여유 있게 돌린다. 가입 시 카드 인증이 필요하지만 Always Free 리소스만 쓰면 청구되지 않는다.

## 1. Oracle VM 만들기

1. https://cloud.oracle.com 가입 (홈 리전은 **South Korea Central (Seoul)** 권장 — 이후 변경 불가)
2. Compute → Instances → **Create Instance**
   - Image: **Ubuntu 24.04** (aarch64)
   - Shape: **Ampere → VM.Standard.A1.Flex → 4 OCPU / 24GB** (Always Free 한도 전부 사용)
   - SSH 키: 본인 공개키 업로드
   - ⚠️ "Out of capacity" 에러가 흔하다(무료 ARM 인기). 시간대 바꿔 재시도하거나 며칠 걸릴 수 있음. 급하면 일단 x86 Micro(1GB, 프리티어 2대)로… 는 이 스택엔 부족하므로 A1을 기다리는 게 맞다.
3. **네트워크 열기** (VCN → Security List → Ingress Rules):
   - `0.0.0.0/0` TCP **80**, **443** 추가 (22는 기본 열림)
4. ⚠️ **오라클 우분투 함정**: OS 안에 iptables REJECT 규칙이 기본 탑재돼 있어 Security List를 열어도 접속이 안 된다. SSH 접속 후:
   ```bash
   sudo iptables -I INPUT 5 -p tcp --dport 80 -j ACCEPT
   sudo iptables -I INPUT 5 -p tcp --dport 443 -j ACCEPT
   sudo netfilter-persistent save
   ```

## 2. 무료 도메인 (DuckDNS)

Let's Encrypt 인증서를 받으려면 도메인이 필요하다. 웹·API를 한 도메인에서
서빙하므로 하나만 있으면 된다.

1. https://www.duckdns.org (GitHub 로그인) → 서브도메인 생성 (예: `welfare`)
2. current ip에 VM 공인 IP 입력 → `welfare.duckdns.org`가 VM을 가리킴

## 3. 서버 셋업

```bash
ssh ubuntu@<VM_IP>

# Docker 설치
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu && exit   # 재접속

# 코드
git clone https://github.com/Han-wo/wel-fare.git && cd wel-fare

# 환경변수
cp infra/.env.prod.example infra/.env.prod
vi infra/.env.prod
```

`.env.prod` 필수 항목: `DOMAIN`(DuckDNS 도메인), `POSTGRES_PASSWORD`/`NEO4J_PASSWORD`/`REDIS_PASSWORD`(신규 생성), `JWT_SECRET`/`JWT_REFRESH_SECRET`(`openssl rand -base64 48`), `ANTHROPIC_API_KEY`(없으면 모든 답변이 죽는다), `VOYAGE_API_KEY`(임베딩), `PUBLIC_DATA_API_KEY` 등 공공데이터 키, `ADMIN_EMAIL`/`ADMIN_PASSWORD`, `WEB_URL`·`API_PUBLIC_URL`(둘 다 `https://<DOMAIN>` — 비워두면 배포 스크립트가 DOMAIN에서 채운다. WEB_URL은 API의 CORS 허용 출처라 틀리면 브라우저 요청이 전부 차단된다).
`scripts/deploy-oracle.sh`가 기동 전에 이 값들을 검사한다. `OPENAI_API_KEY`는 임베딩을 openai로 되돌릴 때만 쓰므로 필수가 아니다.

## 4. 기동

```bash
# 스크립트가 필수값 검사 → WEB_URL·API_PUBLIC_URL 보정 → 전체 기동까지 한다.
bash scripts/deploy-oracle.sh up

# 확인 (마이그레이션은 entrypoint가 자동 실행)
bash scripts/deploy-oracle.sh logs    # "Nest application successfully started"
bash scripts/deploy-oracle.sh check   # API 헬스 + 웹 200
```

ARM VM에서 api·web 이미지를 네이티브 빌드한다. 첫 빌드는 web(Next.js) 때문에
10분 넘게 걸릴 수 있다.

Caddy가 Let's Encrypt 인증서를 자동 발급한다(도메인이 VM IP를 가리킨 상태여야 함).
경로 분기는 `/api/v1/*`만 API로 보낸다 — 웹도 자체 라우트 `/api/brand-logo`를
갖고 있어서 `/api/*`로 넓히면 그 요청이 API로 새 404가 된다.

## 5. 데이터 시딩 (최초 1회, VM 안에서)

시드는 pnpm 실행 환경이 필요하다. VM에 node 없이 컨테이너로 처리:

```bash
docker run --rm -it --network welfare_net \
  -v "$PWD":/repo -w /repo \
  --env-file infra/.env.prod \
  -e DATABASE_URL=postgresql://welfare:<PG비번>@postgres:5432/welfare_ai \
  -e NEO4J_URI=bolt://neo4j:7687 -e NEO4J_USERNAME=neo4j \
  -e QDRANT_URL=http://qdrant:6333 \
  -e REDIS_HOST=redis \
  node:22-alpine sh -c "corepack enable && pnpm install --frozen-lockfile && \
    pnpm --filter @welfare-ai/api db:seed:admin && \
    pnpm --filter @welfare-ai/api db:seed"
```

`db:seed`는 공공데이터 수집 + 임베딩이라 수십 분 + 임베딩 비용이 든다.

이후 갱신은 API 컨테이너 안의 야간 크론(02:00 KST)이 맡는다. 프로덕션 이미지에는 src도
pnpm도 ts-node도 없으므로 시드는 컴파일된 `dist/database/seeds/*.js`를 node로 실행한다
(`DataSyncService`가 실행 형태를 보고 자동으로 고른다).
(네트워크 이름이 다르면 `docker network ls`에서 `*_welfare_net` 확인)

## 6. 이후 배포 (코드 업데이트)

```bash
cd ~/wel-fare && bash scripts/deploy-oracle.sh update   # git pull + api·web 재빌드
```

`NEXT_PUBLIC_*`은 Next.js 빌드 시점에 박히므로, 도메인을 바꾸면 web 이미지를
다시 빌드해야 한다(`update`가 `--build`로 돌리므로 그대로 반영된다).

(원하면 GitHub Actions로 push 시 ssh 자동 배포를 붙일 수 있다 — 다음 단계.)

## 점검 체크리스트

- [ ] `https://<DOMAIN>/api/v1/health` OK, `https://<DOMAIN>/` 에서 웹이 뜸
- [ ] 웹 자체 라우트가 API로 새지 않는지: `https://<DOMAIN>/api/brand-logo` 가 200
- [ ] 회원가입 → 채팅 → SSE 스트리밍 (Caddy `flush_interval -1`로 버퍼링 없음)
- [ ] HITL 패널 제출 → 재개 (네트워크 탭 `hitl=` 파라미터)
- [ ] `/admin/observability` 카드 (ADMIN_EMAIL 계정)
- [ ] VM 재부팅 후 자동 복구 (`restart: unless-stopped`) — `sudo reboot`로 1회 확인 권장

## 메모리 배분 참고 (24GB)

Neo4j heap 1G + PG/Qdrant/Redis 각 수백 MB + API ~1G — 여유가 크다. Neo4j가 커지면 compose의 `NEO4J_dbms_memory_heap_max__size`를 2~4G로 올려도 된다.
