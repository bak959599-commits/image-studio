"""Thin adaptors for vendors whose current image models LiteLLM 1.115.0 cannot reach on its own.

bfl_direct  LiteLLM's black_forest_labs provider only knows FLUX.1-era endpoints (no FLUX.2 / 3 / 3.1).
xai_direct  xAI has no `size` (it takes aspect_ratio + resolution) and its edit endpoint is JSON, not multipart.
fal_direct  LiteLLM's generic fal handler posts to https://fal.run without the model path, so new models fail.

Per-model differences come from the catalogue through the `studio` dict in litellm_params.
All three always return b64_json. Tested against mocks only.
"""

import asyncio
import base64
import time
from urllib.parse import urlparse

import httpx
from litellm.llms.custom_llm import CustomLLM, CustomLLMError

from adaptor_common import (
    Deadline,
    data_uri,
    download_b64,
    env,
    error_text,
    gather_images,
    image_count,
    nearest_ratio,
    parse_size,
    read_images,
    reject_mask,
    retry_after_seconds,
    sniff_mime,
)
from litellm.types.utils import ImageObject

# Vendor-native parameters a caller may add to the request body; anything else is ignored.
PASSTHROUGH = ("seed", "resolution", "aspect_ratio", "output_format", "negative_prompt", "safety_tolerance")


class DirectLLM(CustomLLM):
    name = ""
    default_base = ""

    def __init__(self):
        super().__init__()
        self.http = httpx.AsyncClient(timeout=60)

    def headers(self, api_key: str) -> dict:
        raise NotImplementedError

    async def produce(self, model, prompt, params, images, base, headers, deadline) -> list:
        raise NotImplementedError

    async def _run(self, model, prompt, params, images, api_key, api_base, response):
        if not api_key:
            raise CustomLLMError(500, f"{self.name}: no API key configured")
        if not prompt:
            raise CustomLLMError(400, "A prompt is required")
        deadline = Deadline(float(env("DIRECT_TIMEOUT", "540")))
        base = (api_base or self.default_base).rstrip("/")
        response.data = await self.produce(model, prompt, params, images, base, self.headers(api_key), deadline)
        response.created = int(time.time())
        return response

    async def aimage_generation(self, model, prompt, model_response, api_key, api_base, optional_params, **_):
        return await self._run(model, prompt, optional_params, [], api_key, api_base, model_response)

    async def aimage_edit(self, model, image, prompt, model_response, api_key, api_base, optional_params, **_):
        reject_mask(optional_params, self.name)
        return await self._run(model, prompt, optional_params, read_images(image), api_key, api_base, model_response)

    async def post(self, url: str, headers: dict, body: dict, deadline: Deadline) -> dict:
        """Retries only 429, which is refused before any billing."""
        attempt = 0
        while True:
            deadline.check(self.name)
            try:
                r = await self.http.post(url, headers=headers, json=body, timeout=max(1.0, deadline.remaining()))
            except httpx.TimeoutException:
                raise CustomLLMError(504, f"{self.name}: timed out") from None
            except httpx.TransportError as e:
                raise CustomLLMError(502, f"{self.name} unreachable: {type(e).__name__}") from None
            if r.status_code == 429 and attempt < 3:
                wait = retry_after_seconds(r.headers)
                wait = 2.0 * 2**attempt if wait is None else wait
                attempt += 1
                if wait < deadline.remaining():
                    await asyncio.sleep(wait)
                    continue
            if r.status_code >= 400:
                status = 500 if r.status_code in (401, 403) else 400 if r.status_code == 422 else r.status_code
                raise CustomLLMError(status, f"{self.name} failed (HTTP {r.status_code}): {error_text(r)}")
            return r.json()


def _extras(params) -> dict:
    return {k: params[k] for k in PASSTHROUGH if params.get(k) is not None}


class BFL(DirectLLM):
    name, default_base = "BFL", "https://api.bfl.ai"
    poll_interval = 1.5

    def headers(self, api_key):
        return {"x-key": api_key}

    async def produce(self, model, prompt, params, images, base, headers, deadline):
        flux2 = model.startswith("flux-2")
        limit = 8 if flux2 else 10
        if len(images) > limit:
            raise CustomLLMError(400, f"{model} accepts at most {limit} reference images")
        body = {"prompt": prompt, "output_format": "png", **_extras(params)}
        if flux2:  # FLUX.2 has neither of these fields
            body.pop("resolution", None)
            body.pop("aspect_ratio", None)
        size = parse_size(params.get("size"))
        if size:
            body["width"], body["height"] = size
        for image in images:
            sniff_mime(image)
        encoded = [base64.b64encode(image).decode() for image in images]
        if flux2:
            body.update({"input_image" if i == 0 else f"input_image_{i + 1}": e for i, e in enumerate(encoded)})
        elif encoded:
            body["images"] = encoded
        url = f"{base}/v1/{model}"
        return await gather_images(
            [self._one(url, body, base, headers, deadline) for _ in range(image_count(params))]
        )

    async def _one(self, url, body, base, headers, deadline):
        poll = (await self.post(url, headers, body, deadline)).get("polling_url") or ""
        parsed = urlparse(poll)
        host = parsed.hostname or ""
        on_bfl = parsed.scheme == "https" and (host == "bfl.ai" or host.endswith(".bfl.ai"))
        if not on_bfl and parsed.netloc != urlparse(base).netloc:
            raise CustomLLMError(502, "BFL returned a polling URL on an unexpected host")
        while True:
            await asyncio.sleep(self.poll_interval)
            deadline.check("BFL generation")
            try:
                r = await self.http.get(poll, headers=headers)
            except httpx.TransportError:
                continue
            if r.status_code == 429 or r.status_code >= 500:
                continue
            if r.status_code >= 400:
                raise CustomLLMError(502, f"BFL status check failed (HTTP {r.status_code}): {error_text(r)}")
            status = (result := r.json()).get("status")
            if status == "Ready":
                return [await download_b64(self.http, result["result"]["sample"], Deadline(120))]
            if status in ("Request Moderated", "Content Moderated"):
                raise CustomLLMError(400, f"BFL: {status}")
            if status not in ("Pending", "Reasoning", "Generating"):
                raise CustomLLMError(502, f"BFL job ended with status {status!r}")


class XAI(DirectLLM):
    name, default_base = "xAI", "https://api.x.ai/v1"
    ratios = ("1:1", "3:4", "4:3", "9:16", "16:9", "2:3", "3:2", "1:2", "2:1", "21:9", "5:2")

    def headers(self, api_key):
        return {"Authorization": f"Bearer {api_key}"}

    async def produce(self, model, prompt, params, images, base, headers, deadline):
        body = {"model": model, "prompt": prompt, "n": image_count(params), "response_format": "b64_json"}
        size = parse_size(params.get("size"))
        if size:
            body["aspect_ratio"] = nearest_ratio(size, self.ratios)
            body["resolution"] = "2k" if size[0] * size[1] > 1.7e6 else "1k"
        body.update({k: params[k] for k in ("aspect_ratio", "resolution") if params.get(k)})
        refs = [{"type": "image_url", "url": data_uri(image)} for image in images]
        if len(refs) == 1:
            body["image"] = refs[0]
        elif refs:
            body["images"] = refs
        reply = await self.post(f"{base}/images/{'edits' if refs else 'generations'}", headers, body, deadline)
        return await _collect(self, reply.get("data"), deadline)


class Fal(DirectLLM):
    name, default_base = "fal", "https://fal.run"

    def headers(self, api_key):
        return {"Authorization": f"Key {api_key}"}

    async def produce(self, model, prompt, params, images, base, headers, deadline):
        opts = params.get("studio") or {}
        endpoint = opts.get("edit") if images else model
        if not endpoint:
            raise CustomLLMError(400, f"fal model {model} does not support image editing")
        body = {"prompt": prompt, **_extras(params)}
        size = parse_size(params.get("size"))
        if size and opts.get("ratios"):
            body.setdefault("aspect_ratio", nearest_ratio(size, opts["ratios"]))
        elif size:
            body["image_size"] = {"width": size[0], "height": size[1]}
        if images and opts.get("single_image"):
            if len(images) > 1:
                raise CustomLLMError(400, f"fal model {model} accepts one reference image")
            body["image_url"] = data_uri(images[0])
        elif images:
            body["image_urls"] = [data_uri(image) for image in images]
        n = image_count(params)
        url = f"{base}/{endpoint}"
        if opts.get("native_n", True):
            return await self._one(url, headers, {**body, "num_images": n}, deadline)
        return await gather_images([self._one(url, headers, body, deadline) for _ in range(n)])

    async def _one(self, url, headers, body, deadline):
        reply = await self.post(url, headers, body, deadline)
        return await _collect(self, reply.get("images") or ([reply["image"]] if reply.get("image") else []), deadline)


async def _collect(llm: DirectLLM, items, deadline: Deadline) -> list:
    if not items:
        raise CustomLLMError(502, f"{llm.name} returned no image")
    grace = Deadline(max(30.0, deadline.remaining()))

    async def one(item):
        if item.get("b64_json"):
            return ImageObject(b64_json=item["b64_json"])
        return await download_b64(llm.http, item["url"], grace)

    return list(await asyncio.gather(*(one(i) for i in items)))


bfl_llm, xai_llm, fal_llm = BFL(), XAI(), Fal()
