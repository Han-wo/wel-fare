"""BGE-M3 임베딩 서비스.

왜 별도 서비스인가: 임베딩 모델은 Python 생태계에만 있고, API는 Node다.
HuggingFace TEI를 쓰려 했으나 공식 이미지가 amd64 전용이라 이 Mac(arm64)과
Oracle Ampere(arm64) 양쪽에서 못 쓴다. 그래서 얇은 FastAPI로 직접 감쌌다.

왜 BGE-M3인가 (BGE-M3 논문 Table 1·3, 한국어):
  MKQA  Recall@100 : dense 71.6  vs  OpenAI-3 63.9
  MIRACL nDCG@10   : dense 69.9, sparse 61.5 (BM25 31.2), dense+sparse 71.2
우리가 쓰던 OpenAI 임베딩보다 한국어에서 높고, 같은 forward pass에서
학습된 sparse 토큰 가중치까지 내놓는다(현재는 dense만 쓴다 — 아래 참고).

실측(M4 Pro, 평균 448자 문서):
  MPS 28.1건/초, 질의 18ms  |  CPU 15.7건/초, 질의 42ms

엔드포인트:
  GET  /health  → 모델·디바이스·차원
  POST /embed   → {"texts": [...], "kind": "document"|"query"}
"""

from __future__ import annotations

import logging
import os
import time
from contextlib import asynccontextmanager
from typing import Literal

import torch
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from sentence_transformers import SentenceTransformer

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("embedding")

MODEL_NAME = os.getenv("EMBEDDING_MODEL", "BAAI/bge-m3")
BATCH_SIZE = int(os.getenv("EMBEDDING_BATCH_SIZE", "16"))
# 32자 미만 문서는 거의 없고, 8192는 모델 상한. 우리 최장 문서가 1,892자라
# 넉넉히 잡아도 비용이 늘지 않는다(패딩이 아니라 실제 길이로 처리된다).
MAX_LENGTH = int(os.getenv("EMBEDDING_MAX_LENGTH", "2048"))


def pick_device() -> str:
    explicit = os.getenv("EMBEDDING_DEVICE")
    if explicit:
        return explicit
    if torch.cuda.is_available():
        return "cuda"
    if torch.backends.mps.is_available():
        return "mps"
    return "cpu"


state: dict[str, object] = {}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    device = pick_device()
    log.info("모델 로드 중: %s (device=%s)", MODEL_NAME, device)
    t0 = time.time()
    model = SentenceTransformer(MODEL_NAME, device=device)
    model.max_seq_length = MAX_LENGTH
    dim = model.get_sentence_embedding_dimension()
    log.info("로드 완료: %.1fs, 차원 %d", time.time() - t0, dim)
    state.update(model=model, device=device, dim=dim)
    yield
    state.clear()


app = FastAPI(title="welfare-ai embedding", lifespan=lifespan)


class EmbedRequest(BaseModel):
    texts: list[str] = Field(min_length=1)
    # BGE-M3는 질의에 지시문 접두사가 필요 없다(모델 카드 명시). 그래도 받아
    # 두는 이유는 공급자를 갈아끼울 때 호출부를 안 고치기 위해서다 —
    # Voyage는 input_type, Qwen3는 "Instruct:" 접두사를 요구한다.
    kind: Literal["document", "query"] = "document"


class EmbedResponse(BaseModel):
    embeddings: list[list[float]]
    dim: int
    took_ms: int


@app.get("/health")
def health() -> dict[str, object]:
    if "model" not in state:
        raise HTTPException(503, "모델 로드 중")
    return {
        "status": "ok",
        "model": MODEL_NAME,
        "device": state["device"],
        "dim": state["dim"],
        "max_length": MAX_LENGTH,
    }


@app.post("/embed", response_model=EmbedResponse)
def embed(req: EmbedRequest) -> EmbedResponse:
    model = state.get("model")
    if model is None:
        raise HTTPException(503, "모델 로드 중")

    t0 = time.time()
    # normalize_embeddings: Qdrant 컬렉션이 Cosine이므로 정규화해서 넣는다.
    vectors = model.encode(  # type: ignore[union-attr]
        req.texts,
        batch_size=BATCH_SIZE,
        normalize_embeddings=True,
        show_progress_bar=False,
    )
    return EmbedResponse(
        embeddings=[v.tolist() for v in vectors],
        dim=int(state["dim"]),  # type: ignore[arg-type]
        took_ms=int((time.time() - t0) * 1000),
    )
