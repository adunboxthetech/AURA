"""Build-time download only. Never fetch model code or assets during requests."""
import hashlib
import shutil
import urllib.request
from pathlib import Path

from app.embeddings.hosted_static import FILES, MODEL_ID

REVISION = "f60985c706f192d45d218078e49e5a8b6f15283a"


def install(target: Path) -> None:
    target.mkdir(parents=True, exist_ok=True)
    base = f"https://huggingface.co/{MODEL_ID}/resolve/{REVISION}/0_StaticEmbedding"
    for name, digest in FILES.items():
        with (
            urllib.request.urlopen(f"{base}/{name}", timeout=180) as response,
            (target / name).open("wb") as out,
        ):
            shutil.copyfileobj(response, out)
        with (target / name).open("rb") as artifact:
            if hashlib.file_digest(artifact, "sha256").hexdigest() != digest:
                raise ValueError(f"Invalid embedding artifact: {name}")
    (target / "NOTICE").write_text(f"{MODEL_ID} {REVISION} (Apache-2.0)\n")
    shutil.copyfile("/usr/share/common-licenses/Apache-2.0", target / "LICENSE")


if __name__ == "__main__":
    install(Path("/opt/aura-embeddings"))
