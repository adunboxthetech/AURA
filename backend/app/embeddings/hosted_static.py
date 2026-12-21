"""A pinned, server-hosted retrieval model for quota-independent deployments."""

from __future__ import annotations

import asyncio
import hashlib
from collections.abc import Sequence
from pathlib import Path

from app.core.config import SCHEMA_EMBEDDING_DIMENSIONS
from app.embeddings.protocol import EmbeddingProviderError, EmbeddingTaskType, l2_normalize

MODEL_ID = "sentence-transformers/static-retrieval-mrl-en-v1"
FILES = {
    "model.safetensors": "164fc63ee9f9267be7378fcbd7df99d09788a2f45244c92aa99ae5a574925716",
    "tokenizer.json": "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
}


class HostedStaticProvider:
    dimensions = SCHEMA_EMBEDDING_DIMENSIONS

    def __init__(self, model: str, directory: Path = Path("/opt/aura-embeddings")) -> None:
        if model != MODEL_ID:
            raise ValueError(f"Hosted static embeddings require {MODEL_ID}.")
        from safetensors.numpy import load_file
        from tokenizers import Tokenizer

        for name, digest in FILES.items():
            with (directory / name).open("rb") as artifact:
                if hashlib.file_digest(artifact, "sha256").hexdigest() != digest:
                    raise ValueError(f"Invalid embedding artifact: {name}")
        self._tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
        weights = load_file(str(directory / "model.safetensors"))["embedding.weight"]
        # Matryoshka prefixes are meaningful. Normalize *after* truncation.
        self._weights = weights[:, : self.dimensions]
        self._slots = asyncio.Semaphore(2)

    def _encode(self, texts: Sequence[str]) -> list[list[float]]:
        vectors = []
        for text in texts:
            ids = self._tokenizer.encode(text, add_special_tokens=False).ids
            if not ids:
                raise EmbeddingProviderError("No indexable tokens.", retryable=False)
            # StaticEmbedding averages wordpieces. Sum in bounded blocks to
            # avoid allocating a matrix proportional to a long query.
            total = self._weights[ids[:512]].sum(axis=0)
            for i in range(512, len(ids), 512):
                total += self._weights[ids[i : i + 512]].sum(axis=0)
            vectors.append(l2_normalize(total.tolist(), expected_dimensions=self.dimensions))
        return vectors

    async def embed_texts(
        self, texts: Sequence[str], *, task_type: EmbeddingTaskType = "document"
    ) -> list[list[float]]:
        # The model is symmetric. Queries and documents use identical pooling.
        async with self._slots:
            return await asyncio.to_thread(self._encode, texts)
