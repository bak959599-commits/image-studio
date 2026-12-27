"""Helpers shared by the custom LiteLLM providers (Firefly, BFL, xAI, fal)."""

import asyncio
import base64
import os
import time
from email.utils import parsedate_to_datetime

import httpx
from litellm.llms.custom_llm import CustomLLMError
from litellm.types.utils import ImageObject

MAX_N = 10
MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024


class Deadline:
    """One time budget covering queueing, submission, polling and download."""

    def __init__(self, seconds: float):
        self.at = time.monotonic() + seconds

    def remaining(self) -> float:
        return self.at - time.monotonic()

    def check(self, what: str) -> None:
        if self.remaining() <= 0:
            raise CustomLLMError(504, f"{what}: timed out")


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or "").strip() or default


def parse_size(size) -> tuple[int, int] | None:
    """'1024x1536' -> (1024, 1536). 'auto', None and '' -> None."""
    if size is None or str(size).strip().lower() in ("", "auto"):
        return None
    parts = str(size).lower().replace("*", "x").split("x")
    if len(parts) != 2 or not all(p.strip().isdigit() and int(p) > 0 for p in parts):
        raise CustomLLMError(400, f"Invalid size {size!r}; expected WIDTHxHEIGHT, e.g. 1024x1024")
    return int(parts[0]), int(parts[1])


def nearest_ratio(wh: tuple[int, int], options) -> str:
    """The 'W:H' option whose shape is closest to wh (compared as a ratio, not a difference)."""

    def distance(option: str) -> float:
        w, h = (float(p) for p in option.split(":"))
        a, b = wh[0] / wh[1], w / h
        return max(a, b) / min(a, b)

    return min(options, key=distance)


def image_count(params) -> int:
    try:
        n = int(params.get("n") or 1)
    except (TypeError, ValueError):
        raise CustomLLMError(400, "n must be an integer") from None
    if not 1 <= n <= MAX_N:
        raise CustomLLMError(400, f"n must be between 1 and {MAX_N}")
    return n


def reject_mask(params, provider: str) -> None:
    if params.get("mask"):
        raise CustomLLMError(400, f"{provider}: masks are not supported by this gateway; describe the edit in the prompt")


def sniff_mime(data: bytes) -> str:
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    raise CustomLLMError(400, "Reference images must be PNG, JPEG or WebP")


def read_images(image) -> list[bytes]:
    """Uploaded files as bytes. File paths are refused: this runs on a server."""
    images = image if isinstance(image, list) else [image]
    out = []
    for item in images:
        if item is None:
            continue
        if isinstance(item, tuple):
            item = item[1]
        if hasattr(item, "read"):
            if hasattr(item, "seek"):
                item.seek(0)
            item = item.read()
        if not isinstance(item, (bytes, bytearray)) or not item:
            raise CustomLLMError(400, "Unreadable reference image")
        out.append(bytes(item))
    if not out:
        raise CustomLLMError(400, "At least one reference image is required")
    return out


def data_uri(data: bytes) -> str:
    return f"data:{sniff_mime(data)};base64,{base64.b64encode(data).decode()}"


def retry_after_seconds(headers) -> float | None:
    value = (headers.get("retry-after") or "").strip()
    if not value:
        return None
    try:
        return max(0.0, float(value))
    except ValueError:
        pass
    try:
        return max(0.0, parsedate_to_datetime(value).timestamp() - time.time())
    except (TypeError, ValueError):
        return None


def error_text(response: httpx.Response) -> str:
    return response.text[:500]


async def download_b64(client: httpx.AsyncClient, url: str, deadline: Deadline) -> ImageObject:
    """Fetch a pre-signed result. Deliberately sends no credentials."""
    if url.startswith("data:"):
        return ImageObject(b64_json=url.split(",", 1)[1])
    last = "no attempt made"
    for attempt in range(3):
        deadline.check("Downloading the result")
        try:
            response = await client.get(url, timeout=max(1.0, min(120.0, deadline.remaining())), follow_redirects=True)
            if response.status_code == 200:
                if len(response.content) > MAX_DOWNLOAD_BYTES:
                    raise CustomLLMError(502, "Generated image is unexpectedly large")
                return ImageObject(b64_json=base64.b64encode(response.content).decode())
            last = f"HTTP {response.status_code}"
            if response.status_code < 500:
                break
        except httpx.TransportError as e:
            last = type(e).__name__
        await asyncio.sleep(min(0.5 * 2**attempt, max(0.0, deadline.remaining())))
    raise CustomLLMError(502, f"The image was generated but could not be downloaded: {last}")


async def gather_images(jobs) -> list[ImageObject]:
    """Run jobs together. Images already paid for are returned even if a sibling job failed."""
    results = await asyncio.gather(*jobs, return_exceptions=True)
    images = [image for r in results if isinstance(r, list) for image in r]
    if images:
        return images
    raise next(r for r in results if isinstance(r, BaseException))
