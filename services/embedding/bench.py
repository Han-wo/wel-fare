"""BGE-M3 처리량/지연 실측.

실제 Qdrant 페이로드에서 문서를 뽑아 재는다 — 합성 텍스트로 재면
한국어 토큰 길이가 달라져 숫자가 틀어진다.

실행: .venv/bin/python bench.py [문서수]
"""

import json
import sys
import time
import urllib.request

QDRANT = "http://localhost:6333"
MODEL = "BAAI/bge-m3"
N = int(sys.argv[1]) if len(sys.argv) > 1 else 512


def fetch_docs(n: int) -> list[str]:
    """정책 컬렉션에서 본문 n개를 가져온다."""
    out: list[str] = []
    offset = None
    while len(out) < n:
        body = {"limit": min(1000, n - len(out)), "with_payload": ["content"], "with_vector": False}
        if offset is not None:
            body["offset"] = offset
        req = urllib.request.Request(
            f"{QDRANT}/collections/welfare_policies/points/scroll",
            data=json.dumps(body).encode(),
            headers={"content-type": "application/json"},
        )
        res = json.loads(urllib.request.urlopen(req).read())
        pts = res["result"]["points"]
        if not pts:
            break
        out.extend(p["payload"]["content"] for p in pts if p["payload"].get("content"))
        offset = res["result"].get("next_page_offset")
        if offset is None:
            break
    return out[:n]


def main() -> None:
    import torch
    from sentence_transformers import SentenceTransformer

    docs = fetch_docs(N)
    chars = sum(len(d) for d in docs)
    print(f"표본 {len(docs)}건 / 평균 {chars // max(1, len(docs))}자")

    for device in ("mps", "cpu"):
        if device == "mps" and not torch.backends.mps.is_available():
            continue
        print(f"\n── {device} ──")

        t0 = time.time()
        model = SentenceTransformer(MODEL, device=device)
        print(f"  로드: {time.time() - t0:.1f}s")

        # 워밍업 (첫 배치는 커널 컴파일이 섞여 느리다)
        model.encode(docs[:8], batch_size=8, show_progress_bar=False)

        t0 = time.time()
        vecs = model.encode(docs, batch_size=16, show_progress_bar=False, normalize_embeddings=True)
        dt = time.time() - t0
        rate = len(docs) / dt
        print(f"  문서 {len(docs)}건: {dt:.1f}s  →  {rate:.1f}건/초")
        print(f"  차원: {len(vecs[0])}")

        total = 83_242
        eta = total / rate
        print(f"  전체 {total:,}건 추정: {eta / 60:.1f}분 ({eta / 3600:.2f}시간)")

        # 질의 1건 지연 — TTFB에 직접 더해지는 값
        q = "서울 청년 월세 지원 알려줘"
        model.encode([q], show_progress_bar=False)  # 워밍업
        lat = []
        for _ in range(10):
            t0 = time.time()
            model.encode([q], show_progress_bar=False, normalize_embeddings=True)
            lat.append((time.time() - t0) * 1000)
        lat.sort()
        print(f"  질의 1건: 중앙값 {lat[len(lat) // 2]:.0f}ms / 최대 {lat[-1]:.0f}ms")

        del model
        if device == "mps":
            torch.mps.empty_cache()


if __name__ == "__main__":
    main()
