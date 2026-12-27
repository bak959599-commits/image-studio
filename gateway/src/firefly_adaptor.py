"""Adobe Firefly Services as a LiteLLM custom provider (`firefly/<model>`).

Source of truth: Adobe's OpenAPI document (AdobeDocs/ffs-firefly-api, static/firefly-api.json, v3.0.0), which
is what the public API reference renders. Read on 2026-12-23. Everything here has been tested against mocks
only; nothing has been run against the live API.
"""

import asyncio
import collections
import time
from dataclasses import dataclass
from urllib.parse import urljoin, urlparse

import httpx
from litellm.llms.custom_llm import CustomLLM, CustomLLMError

from adaptor_common import (
    Deadline,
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

# --- Adobe schema constants: the only place to edit if the live API disagrees ---------------------------------

UPLOAD_PATH = "/v2/storage/image"

# AMBIGUOUS IN ADOBE'S DOCS. The "Migrating to Image5" guide says aspectRatio, modelId and modelSpecificPayload
# were removed and `size` replaces them. The OpenAPI reference AND the Image5 feature guide both still use them.
# We follow the reference. If live calls return 422, this block and _v4_body() are what to change.
V4_PATH = "/v4/images/generate-async"
V4_MODEL_VERSION = "image5"  # x-model-version, required header
V4_MODEL_ID = "firefly_image"
V4_RATIOS = ("1:1", "4:3", "3:4", "16:9", "9:16")
V4_MAX_PROMPT = 1500
V4_MAX_REFERENCE_BYTES = 10 * 1024 * 1024

V3_PATH = "/v3/images/generate-async"
V3_SIZES = {"1:1": (2048, 2048), "4:3": (2304, 1792), "3:4": (1792, 2304), "16:9": (2688, 1536), "9:16": (1440, 2560)}
V3_MAX_PROMPT = 1024
V3_MAX_VARIATIONS = 4

# model name in the catalogue -> x-model-version header for the v3 endpoint
V3_MODELS = {"image4-standard": "image4_standard", "image4-ultra": "image4_ultra"}
V4_MODEL = "image5"

PENDING = {"pending", "running", "cancel_pending"}

# Adobe does not say whether uploads count towards "4 requests per minute", so we assume they do.
UPLOADS_COUNT_TOWARDS_LIMIT = True
# --------------------------------------------------------------------------------------------------------------


@dataclass
class FireflySettings:
    client_id: str
    client_secret: str
    api_base: str = "https://firefly-api.adobe.io"
    ims_base: str = "https://ims-na1.adobelogin.com"
    scopes: str = "openid,AdobeID,read_organizations,firefly_enterprise,firefly_api,ff_apis"
    rpm: int = 4
    window: float = 60.0
    timeout: float = 540.0
    poll_initial: float = 2.0
    poll_max: float = 10.0
    backoff: float = 5.0

    @classmethod
    def from_env(cls) -> "FireflySettings":
        client_id, secret = env("FIREFLY_CLIENT_ID"), env("FIREFLY_CLIENT_SECRET")
        if not client_id or not secret:
            raise CustomLLMError(500, "Firefly is not configured: set FIREFLY_CLIENT_ID and FIREFLY_CLIENT_SECRET")
        return cls(
            client_id,
            secret,
            api_base=env("FIREFLY_API_BASE", cls.api_base).rstrip("/"),
            ims_base=env("FIREFLY_IMS_BASE", cls.ims_base).rstrip("/"),
            scopes=env("FIREFLY_SCOPES", cls.scopes),
            rpm=max(1, int(env("FIREFLY_RPM", str(cls.rpm)))),
            timeout=float(env("FIREFLY_TIMEOUT", str(cls.timeout))),
        )


class RateLimiter:
    """Sliding window, first come first served. Per process, so run the proxy with a single worker."""

    def __init__(self, rpm: int, window: float):
        self.rpm, self.window = rpm, window
        self.sent: collections.deque[float] = collections.deque()
        self.blocked_until = 0.0
        self.lock = asyncio.Lock()

    def penalise(self, seconds: float) -> None:
        self.blocked_until = max(self.blocked_until, time.monotonic() + seconds)

    async def acquire(self, deadline: Deadline) -> None:
        busy = CustomLLMError(429, "Firefly rate-limit queue is full; try again in a minute")
        try:
            await asyncio.wait_for(self.lock.acquire(), max(0.0, deadline.remaining()))
        except asyncio.TimeoutError:
            raise busy from None
        try:
            while True:
                now = time.monotonic()
                while self.sent and now - self.sent[0] >= self.window:
                    self.sent.popleft()
                wait = self.blocked_until - now
                if len(self.sent) >= self.rpm:
                    wait = max(wait, self.sent[0] + self.window - now)
                if wait <= 0:
                    self.sent.append(now)
                    return
                if wait > deadline.remaining():
                    raise busy
                await asyncio.sleep(wait)
        finally:
            self.lock.release()


class FireflyClient:
    def __init__(self, settings: FireflySettings):
        self.s = settings
        self.limiter = RateLimiter(settings.rpm, settings.window)
        self.http = httpx.AsyncClient(timeout=60)
        self._token = ""
        self._refresh_at = 0.0
        self._token_lock = asyncio.Lock()

    # -- auth --------------------------------------------------------------------------------------------------
    async def token(self) -> str:
        async with self._token_lock:
            if self._token and time.monotonic() < self._refresh_at:
                return self._token
            try:
                r = await self.http.post(
                    f"{self.s.ims_base}/ims/token/v3",
                    data={
                        "grant_type": "client_credentials",
                        "client_id": self.s.client_id,
                        "client_secret": self.s.client_secret,
                        "scope": self.s.scopes,
                    },
                )
            except httpx.TransportError as e:
                raise CustomLLMError(502, f"Adobe IMS unreachable: {type(e).__name__}") from None
            if r.status_code != 200:
                # 500, not 401: the caller's gateway key is fine, the gateway's Adobe credentials are not.
                raise CustomLLMError(500, f"Adobe IMS refused the Firefly credentials (HTTP {r.status_code})")
            body = r.json()
            self._token = body["access_token"]
            lifetime = float(body.get("expires_in") or 3600)
            # Refresh five minutes early; short-lived tokens at half-life.
            self._refresh_at = time.monotonic() + max(lifetime / 2, lifetime - 300)
            return self._token

    # -- transport ---------------------------------------------------------------------------------------------
    async def request(self, method: str, url: str, deadline: Deadline, limited: bool, headers=None, **kwargs):
        """Send with auth. Retries 429 (honouring retry-after) and one expired token; never retries a 5xx submit."""
        reauthenticated, attempt = False, 0
        while True:
            deadline.check("Firefly")
            token = await self.token()
            if limited:
                await self.limiter.acquire(deadline)
            r = await self.http.request(
                method,
                url,
                headers={"Authorization": f"Bearer {token}", "x-api-key": self.s.client_id, **(headers or {})},
                timeout=max(1.0, min(60.0, deadline.remaining())),
                **kwargs,
            )
            if r.status_code == 401 and not reauthenticated:
                reauthenticated = True
                if self._token == token:
                    self._refresh_at = 0.0
                continue
            if r.status_code == 429:
                wait = retry_after_seconds(r.headers)
                if wait is None:
                    wait = min(60.0, self.s.backoff * 2**attempt)
                attempt += 1
                self.limiter.penalise(wait)
                if wait >= deadline.remaining():
                    raise CustomLLMError(429, f"Firefly rate limit reached; retry after {int(wait) + 1}s")
                await asyncio.sleep(wait)
                continue
            return r

    async def send(self, what: str, path: str, deadline: Deadline, limited=True, **kwargs) -> dict:
        try:
            r = await self.request("POST", self.s.api_base + path, deadline, limited, **kwargs)
        except httpx.TransportError as e:
            raise CustomLLMError(502, f"Firefly {what} failed: {type(e).__name__}") from None
        if r.status_code >= 400:
            # 401/403 from Adobe concern the gateway's entitlement, not the caller's key.
            status = 500 if r.status_code in (401, 403) else 400 if r.status_code in (422, 451) else r.status_code
            raise CustomLLMError(status, f"Firefly {what} failed (HTTP {r.status_code}): {error_text(r)}")
        return r.json()

    def _trusted(self, link: str) -> str:
        """Bearer tokens only ever go to Adobe's API hosts, whatever URL a response contains."""
        url = urljoin(self.s.api_base + "/", link)
        base, got = urlparse(self.s.api_base), urlparse(url)
        same_origin = (got.scheme, got.netloc) == (base.scheme, base.netloc)
        if same_origin or (got.scheme == "https" and (got.hostname or "").endswith(".adobe.io")):
            return url
        raise CustomLLMError(502, "Firefly returned a status URL on an unexpected host")

    # -- operations --------------------------------------------------------------------------------------------
    async def upload(self, data: bytes, deadline: Deadline) -> str:
        body = await self.send(
            "image upload",
            UPLOAD_PATH,
            deadline,
            limited=UPLOADS_COUNT_TOWARDS_LIMIT,
            headers={"Content-Type": sniff_mime(data)},
            content=data,
        )
        return body["images"][0]["id"]

    async def generate(self, path: str, version: str, body: dict, deadline: Deadline) -> list:
        accepted = await self.send("request", path, deadline, headers={"x-model-version": version}, json=body)
        # v3 answers {jobId, statusUrl, cancelUrl}; v4 answers {links: {result: {href}, cancel: {href}}}.
        links = accepted.get("links") or {}
        status_url = accepted.get("statusUrl") or (links.get("result") or {}).get("href")
        cancel_url = accepted.get("cancelUrl") or (links.get("cancel") or {}).get("href")
        if not status_url:
            raise CustomLLMError(502, "Firefly accepted the job but returned no status URL")
        try:
            result = await self._poll(self._trusted(status_url), deadline)
        except CustomLLMError as e:
            if e.status_code == 504 and cancel_url:
                await self._cancel(cancel_url)
            raise
        urls = [(o.get("image") or {}).get("url") for o in result.get("outputs") or []]
        if not urls or not all(urls):
            raise CustomLLMError(502, "Firefly reported success without an image")
        # The deadline guarded the generation; give a finished image a fair chance to download.
        grace = Deadline(max(30.0, deadline.remaining()))
        return list(await asyncio.gather(*(download_b64(self.http, u, grace) for u in urls)))

    async def _poll(self, url: str, deadline: Deadline) -> dict:
        delay = self.s.poll_initial
        while True:
            await asyncio.sleep(min(delay, max(0.0, deadline.remaining())))
            deadline.check("Firefly generation")
            delay = min(self.s.poll_max, delay * 1.5)
            try:
                r = await self.request("GET", url, deadline, limited=False)
            except httpx.TransportError:
                continue
            if r.status_code >= 500:
                continue
            if r.status_code >= 400:
                raise CustomLLMError(502, f"Firefly status check failed (HTTP {r.status_code}): {error_text(r)}")
            body = r.json()
            status = str(body.get("status") or "").lower()
            if status == "succeeded":
                return body.get("result") or {}
            if status not in PENDING:
                reason = body.get("message") or body.get("error_code") or "no reason given"
                raise CustomLLMError(502, f"Firefly job {status or 'returned an unknown state'}: {reason}")

    async def _cancel(self, url: str) -> None:
        try:
            await self.request("PUT", self._trusted(url), Deadline(10), limited=False)
        except (httpx.HTTPError, CustomLLMError):
            pass


def _check_prompt(prompt, limit: int) -> str:
    if not prompt:
        raise CustomLLMError(400, "Firefly requires a prompt")
    if len(prompt) > limit:
        raise CustomLLMError(400, f"Prompt is {len(prompt)} characters; this Firefly model accepts at most {limit}")
    return prompt


def _v4_body(prompt: str, params, upload_id: str | None) -> dict:
    body = {"prompt": _check_prompt(prompt, V4_MAX_PROMPT), "modelId": V4_MODEL_ID, "numVariations": 1}
    size = parse_size(params.get("size"))
    if size:
        megapixels = size[0] * size[1] / 1e6
        body["resolutionLevel"] = "1MP" if megapixels <= 1.7 else "2.4MP" if megapixels <= 3.2 else "4MP"
    if upload_id:
        # aspectRatio must be omitted (or "auto") when a reference image is present.
        body["referenceBlobs"] = [{"source": {"uploadId": upload_id}, "usage": "general"}]
    elif size:
        body["aspectRatio"] = nearest_ratio(size, V4_RATIOS)
    if params.get("quality") in ("high", "hd"):
        body["modelSpecificPayload"] = {"prompt_reasoner": "quality"}
    return body


def _v3_body(prompt: str, params, count: int, upload_id: str | None) -> dict:
    body = {"prompt": _check_prompt(prompt, V3_MAX_PROMPT), "numVariations": count}
    size = parse_size(params.get("size"))
    if size:
        width, height = V3_SIZES[nearest_ratio(size, V3_SIZES)]
        body["size"] = {"width": width, "height": height}
    if params.get("style") in ("photo", "art"):
        body["contentClass"] = params["style"]
    if upload_id:
        body["style"] = {"imageReference": {"source": {"uploadId": upload_id}}}
    return body


class FireflyLLM(CustomLLM):
    def __init__(self, settings: FireflySettings | None = None):
        super().__init__()
        self._settings = settings
        self._client: FireflyClient | None = None

    def client(self) -> FireflyClient:
        if self._client is None:
            self._client = FireflyClient(self._settings or FireflySettings.from_env())
        return self._client

    async def _run(self, model: str, prompt, params, references: list[bytes], response):
        name = model.removeprefix("firefly/")
        if name != V4_MODEL and name not in V3_MODELS:
            raise CustomLLMError(400, f"Unknown Firefly model {name!r}")
        client, n = self.client(), image_count(params)
        deadline = Deadline(client.s.timeout)
        # Validate everything before spending rate limit on an upload.
        parse_size(params.get("size"))
        _check_prompt(prompt, V4_MAX_PROMPT if name == V4_MODEL else V3_MAX_PROMPT)
        if len(references) > 1:
            raise CustomLLMError(400, "Firefly accepts one reference image")
        if references and len(references[0]) > V4_MAX_REFERENCE_BYTES:
            raise CustomLLMError(400, "Firefly reference images must be 10 MB or smaller")
        upload_id = await client.upload(references[0], deadline) if references else None

        if name == V4_MODEL:  # one image per request, so n images means n requests
            body = _v4_body(prompt, params, upload_id)
            jobs = [client.generate(V4_PATH, V4_MODEL_VERSION, body, deadline) for _ in range(n)]
        else:
            counts = [V3_MAX_VARIATIONS] * (n // V3_MAX_VARIATIONS)
            counts += [n % V3_MAX_VARIATIONS] if n % V3_MAX_VARIATIONS else []
            jobs = [
                client.generate(V3_PATH, V3_MODELS[name], _v3_body(prompt, params, c, upload_id), deadline)
                for c in counts
            ]
        response.data = await gather_images(jobs)
        response.created = int(time.time())
        return response

    async def aimage_generation(self, model, prompt, model_response, optional_params, **_):
        return await self._run(model, prompt, optional_params, [], model_response)

    async def aimage_edit(self, model, image, prompt, model_response, optional_params, **_):
        reject_mask(optional_params, "Firefly")
        return await self._run(model, prompt, optional_params, read_images(image), model_response)


firefly_llm = FireflyLLM()
