"""Firefly and direct adaptors against an in-memory HTTP transport."""

import asyncio
import base64
import io
import json
import time

import httpx
import pytest
from litellm.llms.custom_llm import CustomLLMError
from litellm.types.utils import ImageResponse

from adaptor_common import nearest_ratio, parse_size, read_images, retry_after_seconds
from direct_adaptors import BFL, XAI, Fal
from firefly_adaptor import FireflyClient, FireflyLLM, FireflySettings, RateLimiter

PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 32
API, IMS = "https://firefly-api.adobe.io", "https://ims-na1.adobelogin.com"
RESULT_URL = "https://pre-signed.s3.amazonaws.com/out.png"


class Adobe:
    """Mock of IMS + Firefly. `script` maps an endpoint name to queued responses that override the default."""

    def __init__(self, **script):
        self.calls, self.script, self.expires_in = [], script, 86399
        self.polls_before_success, self.tokens = 1, 0

    def count(self, name):
        return sum(c[0] == name for c in self.calls)

    def bodies(self, name):
        return [json.loads(c[1].content) for c in self.calls if c[0] == name]

    def __call__(self, request):
        url = str(request.url)
        name = next(
            n
            for n, part in (
                ("token", "/ims/token/v3"), ("upload", "/v2/storage/image"), ("v4", "/v4/images/generate-async"),
                ("v3", "/v3/images/generate-async"), ("status", "/v3/status/"), ("cancel", "/v3/cancel/"),
                ("download", "amazonaws.com"),
            )
            if part in url
        )  # fmt: skip
        self.calls.append((name, request))
        if name not in ("token", "download"):
            assert request.headers["x-api-key"] == "cid"
            assert request.headers["authorization"].startswith("Bearer tok")
        if self.script.get(name):
            queued = self.script[name].pop(0)
            if isinstance(queued, Exception):
                raise queued
            return queued
        if name == "token":
            self.tokens += 1
            return httpx.Response(200, json={"access_token": f"tok{self.tokens}", "expires_in": self.expires_in})
        if name == "upload":
            return httpx.Response(200, json={"images": [{"id": "up-1"}]})
        if name == "v4":
            links = {"result": {"href": f"{API}/v3/status/j"}, "cancel": {"href": f"{API}/v3/cancel/j"}}
            return httpx.Response(200, json={"links": links})
        if name == "v3":
            return httpx.Response(
                202, json={"jobId": "j", "statusUrl": f"{API}/v3/status/j", "cancelUrl": f"{API}/v3/cancel/j"}
            )
        if name == "status":
            if self.count("status") <= self.polls_before_success:
                return httpx.Response(200, json={"status": "running", "jobId": "j"})
            outputs = [{"seed": 1, "image": {"url": RESULT_URL}}]
            return httpx.Response(200, json={"status": "succeeded", "jobId": "j", "result": {"outputs": outputs}})
        if name == "cancel":
            return httpx.Response(200)
        assert "authorization" not in request.headers  # credentials must not reach the storage host
        return httpx.Response(200, content=PNG)


def firefly(adobe, **over):
    settings = FireflySettings("cid", "sec", **{"poll_initial": 0.001, "poll_max": 0.002, "backoff": 0.01, "rpm": 100} | over)
    llm = FireflyLLM(settings)
    llm._client = FireflyClient(settings)
    llm._client.http = httpx.AsyncClient(transport=httpx.MockTransport(adobe))
    return llm


def generate(llm, model="image5", prompt="a cat", **params):
    return llm.aimage_generation(
        model=model, prompt=prompt, model_response=ImageResponse(), optional_params=params,
        api_key=params.pop("api_key", "key"), api_base=params.pop("api_base", None),
    )  # fmt: skip


def edit(llm, images, model="image5", prompt="make it night", **params):
    return llm.aimage_edit(
        model=model, image=images, prompt=prompt, model_response=ImageResponse(), optional_params=params,
        api_key="key", api_base=None,
    )  # fmt: skip


def upload_file(data=PNG):
    f = io.BytesIO(data)
    f.name = "in.png"
    return f


# --- Firefly ----------------------------------------------------------------------------------------------------
async def test_v4_round_trip():
    adobe = Adobe()
    out = await generate(firefly(adobe), size="1536x1024", quality="high")
    assert [base64.b64decode(d.b64_json) for d in out.data] == [PNG]
    (body,) = adobe.bodies("v4")
    assert body == {
        "prompt": "a cat", "modelId": "firefly_image", "numVariations": 1, "aspectRatio": "4:3",
        "resolutionLevel": "1MP", "modelSpecificPayload": {"prompt_reasoner": "quality"},
    }  # fmt: skip
    request = next(r for n, r in adobe.calls if n == "v4")
    assert request.headers["x-model-version"] == "image5"
    form = next(r for n, r in adobe.calls if n == "token").content.decode()
    assert "grant_type=client_credentials" in form and "client_id=cid" in form


async def test_v3_round_trip_batches_variations():
    adobe = Adobe()
    await generate(firefly(adobe), model="image4-ultra", size="1024x1792", n=6)
    assert sorted(b["numVariations"] for b in adobe.bodies("v3")) == [2, 4]
    assert adobe.bodies("v3")[0]["size"] == {"width": 1440, "height": 2560}
    assert next(r for n, r in adobe.calls if n == "v3").headers["x-model-version"] == "image4_ultra"


async def test_v4_n_becomes_n_requests():
    adobe = Adobe()
    assert len((await generate(firefly(adobe), n=3)).data) == 3
    assert adobe.count("v4") == 3


async def test_edit_uploads_then_references():
    adobe = Adobe()
    await edit(firefly(adobe), [upload_file()], size="1024x1024")
    upload = next(r for n, r in adobe.calls if n == "upload")
    assert upload.content == PNG and upload.headers["content-type"] == "image/png"
    (body,) = adobe.bodies("v4")
    assert body["referenceBlobs"] == [{"source": {"uploadId": "up-1"}, "usage": "general"}]
    assert "aspectRatio" not in body


async def test_v3_edit_is_a_style_reference():
    adobe = Adobe()
    await edit(firefly(adobe), [upload_file()], model="image4-standard")
    assert adobe.bodies("v3")[0]["style"] == {"imageReference": {"source": {"uploadId": "up-1"}}}


async def test_token_is_cached_even_for_concurrent_first_calls():
    adobe = Adobe()
    llm = firefly(adobe)
    await asyncio.gather(*(generate(llm) for _ in range(4)))
    await generate(llm)
    assert adobe.count("token") == 1


async def test_token_refreshes_before_expiry():
    adobe = Adobe()
    adobe.expires_in = 0.02  # half-life 0.01s
    llm = firefly(adobe)
    await generate(llm)
    await asyncio.sleep(0.03)
    await generate(llm)
    assert adobe.count("token") >= 2


async def test_expired_token_is_replaced_once():
    adobe = Adobe(v4=[httpx.Response(401)])
    await generate(firefly(adobe))
    assert adobe.count("token") == 2 and adobe.count("v4") == 2
    adobe = Adobe(v4=[httpx.Response(401), httpx.Response(401)])
    with pytest.raises(CustomLLMError) as e:
        await generate(firefly(adobe))
    assert e.value.status_code == 500 and adobe.count("v4") == 2


async def test_bad_credentials_do_not_leak():
    adobe = Adobe(token=[httpx.Response(400, json={"error": "invalid_client", "echo": "sec"})])
    with pytest.raises(CustomLLMError) as e:
        await generate(firefly(adobe))
    assert e.value.status_code == 500 and "sec" not in e.value.message.split()


async def test_429_honours_retry_after():
    adobe = Adobe(v4=[httpx.Response(429, headers={"retry-after": "0.2"})])
    start = time.monotonic()
    await generate(firefly(adobe))
    assert time.monotonic() - start >= 0.18 and adobe.count("v4") == 2


async def test_429_without_header_backs_off_and_status_429_is_survived():
    adobe = Adobe(v4=[httpx.Response(429), httpx.Response(429)], status=[httpx.Response(429)])
    await generate(firefly(adobe))
    assert adobe.count("v4") == 3


async def test_429_longer_than_the_budget_fails_fast():
    adobe = Adobe(v4=[httpx.Response(429, headers={"retry-after": "900"})])
    start = time.monotonic()
    with pytest.raises(CustomLLMError) as e:
        await generate(firefly(adobe, timeout=5))
    assert e.value.status_code == 429 and time.monotonic() - start < 1


async def test_timeout_cancels_the_job():
    adobe = Adobe()
    adobe.polls_before_success = 10**9
    with pytest.raises(CustomLLMError) as e:
        await generate(firefly(adobe, timeout=0.1))
    assert e.value.status_code == 504 and adobe.count("cancel") == 1


@pytest.mark.parametrize("status", ["failed", "cancelled", "timeout"])
async def test_failure_states(status):
    reply = httpx.Response(200, json={"status": status, "jobId": "j", "error_code": "x", "message": "why"})
    with pytest.raises(CustomLLMError, match=f"{status}: why"):
        await generate(firefly(Adobe(status=[reply])))


async def test_polling_survives_5xx_and_network_errors_but_submit_is_not_repeated():
    adobe = Adobe(status=[httpx.Response(503), httpx.ConnectError("x")])
    await generate(firefly(adobe))
    adobe = Adobe(v4=[httpx.Response(503, text="down")])
    with pytest.raises(CustomLLMError) as e:
        await generate(firefly(adobe))
    assert e.value.status_code == 503 and adobe.count("v4") == 1


async def test_content_policy_becomes_400():
    with pytest.raises(CustomLLMError) as e:
        await generate(firefly(Adobe(v4=[httpx.Response(451, json={"error_code": "prompt_unsafe"})])))
    assert e.value.status_code == 400 and "prompt_unsafe" in e.value.message


async def test_status_url_on_a_foreign_host_never_gets_the_token():
    adobe = Adobe(v4=[httpx.Response(200, json={"links": {"result": {"href": "https://evil.example/v3/status/j"}}})])
    with pytest.raises(CustomLLMError, match="unexpected host"):
        await generate(firefly(adobe))
    assert adobe.count("status") == 0


async def test_partial_success_returns_paid_images():
    adobe = Adobe(v4=[httpx.Response(500)])
    assert len((await generate(firefly(adobe), n=2)).data) == 1


async def test_bad_input_costs_no_request():
    adobe = Adobe()
    llm = firefly(adobe)
    for call in (
        generate(llm, prompt="x" * 1501), generate(llm, prompt="x" * 1025, model="image4-ultra"),
        generate(llm, size="huge"), generate(llm, n=11), generate(llm, model="image9"),
        edit(llm, [upload_file(), upload_file()]), edit(llm, [upload_file(b"GIF89a")]),
        edit(llm, [upload_file()], mask=upload_file()), edit(llm, [upload_file(PNG + b"\0" * 10**7 * 2)]),
    ):  # fmt: skip
        with pytest.raises(CustomLLMError) as e:
            await call
        assert e.value.status_code == 400
    assert adobe.count("upload") == adobe.count("v4") == adobe.count("v3") == 0


async def test_limiter_spaces_requests_and_rejects_hopeless_waits():
    adobe = Adobe()
    llm = firefly(adobe, rpm=2, window=0.3)
    start = time.monotonic()
    await generate(llm, n=5)
    assert time.monotonic() - start >= 0.55  # 2 now, 2 after one window, 1 after two
    llm = firefly(Adobe(), rpm=1, window=60, timeout=0.5)
    await generate(llm)
    with pytest.raises(CustomLLMError) as e:
        await generate(llm)
    assert e.value.status_code == 429


async def test_limiter_is_first_come_first_served():
    from adaptor_common import Deadline

    limiter, order = RateLimiter(1, 0.05), []

    async def job(i):
        await limiter.acquire(Deadline(5))
        order.append(i)

    await asyncio.gather(*(job(i) for i in range(5)))
    assert order == [0, 1, 2, 3, 4]


def test_missing_settings(monkeypatch):
    monkeypatch.delenv("FIREFLY_CLIENT_ID", raising=False)
    with pytest.raises(CustomLLMError, match="not configured"):
        FireflySettings.from_env()


# --- Direct adaptors ----------------------------------------------------------------------------------------------
def direct(cls, handler):
    llm = cls()
    llm.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    llm.poll_interval = 0.001
    return llm


@pytest.mark.parametrize("model, key", [("flux-3.1-image", "images"), ("flux-2-pro", "input_image")])
async def test_bfl(model, key):
    seen, polls = [], iter(["Pending", "Generating", "Ready"])

    def handler(r):
        if r.method == "POST":
            seen.append((r.url.path, json.loads(r.content), r.headers["x-key"]))
            return httpx.Response(200, json={"id": "1", "polling_url": "https://gateway.bfl.ai/v1/get_result?id=1"})
        if r.url.host == "gateway.bfl.ai":
            return httpx.Response(200, json={"status": next(polls), "result": {"sample": "https://cdn.example/x"}})
        assert "x-key" not in r.headers
        return httpx.Response(200, content=PNG)

    out = await edit(direct(BFL, handler), [upload_file(), upload_file()], model=model, size="1024x768")
    assert base64.b64decode(out.data[0].b64_json) == PNG
    path, body, _ = seen[0]
    assert path == f"/v1/{model}" and (body["width"], body["height"]) == (1024, 768)
    assert body[key] and (len(body["images"]) == 2 if key == "images" else body["input_image_2"])


async def test_bfl_moderation_and_foreign_polling_host():
    def moderated(r):
        if r.method == "POST":
            return httpx.Response(200, json={"id": "1", "polling_url": "https://api.bfl.ai/r"})
        return httpx.Response(200, json={"status": "Content Moderated"})

    with pytest.raises(CustomLLMError) as e:
        await generate(direct(BFL, moderated), model="flux-2-pro")
    assert e.value.status_code == 400
    foreign = lambda r: httpx.Response(200, json={"id": "1", "polling_url": "https://bfl.ai.evil.example/r"})  # noqa: E731
    with pytest.raises(CustomLLMError, match="unexpected host"):
        await generate(direct(BFL, foreign), model="flux-2-pro")


async def test_xai():
    seen = []

    def handler(r):
        seen.append((r.url.path, json.loads(r.content)))
        return httpx.Response(200, json={"data": [{"b64_json": "QUJD"}]})

    llm = direct(XAI, handler)
    assert (await generate(llm, model="grok", size="1792x1024", n=2)).data[0].b64_json == "QUJD"
    path, body = seen[0]
    assert path == "/v1/images/generations" and "size" not in body
    assert (body["aspect_ratio"], body["resolution"], body["n"]) == ("16:9", "2k", 2)
    await edit(llm, [upload_file()], model="grok")
    await edit(llm, [upload_file(), upload_file()], model="grok")
    assert seen[1][0] == "/v1/images/edits" and seen[1][1]["image"]["url"].startswith("data:image/png;base64,")
    assert len(seen[2][1]["images"]) == 2 and "image" not in seen[2][1]


async def test_fal_options():
    seen = []

    def handler(r):
        if r.method == "GET":
            return httpx.Response(200, content=PNG)
        seen.append((r.url.path, json.loads(r.content)))
        return httpx.Response(200, json={"images": [{"url": "https://cdn.example/a.png"}]})

    llm = direct(Fal, handler)
    out = await generate(llm, model="v/pix", size="1024x768", n=2)
    assert base64.b64decode(out.data[0].b64_json) == PNG
    assert seen[0] == ("/v/pix", {"prompt": "a cat", "image_size": {"width": 1024, "height": 768}, "num_images": 2})
    await generate(llm, model="v/r", size="1920x1080", n=2, studio={"ratios": ["1:1", "16:9"], "native_n": False})
    assert len(seen) == 3 and seen[1][1] == {"prompt": "a cat", "aspect_ratio": "16:9"}
    await edit(llm, [upload_file()], model="v/t2i", studio={"edit": "v/edit", "single_image": True})
    assert seen[3][0] == "/v/edit" and seen[3][1]["image_url"].startswith("data:image/png")
    with pytest.raises(CustomLLMError, match="does not support image editing"):
        await edit(llm, [upload_file()], model="v/t2i")


# --- Helpers --------------------------------------------------------------------------------------------------------
def test_helpers():
    assert parse_size("auto") is None and parse_size("1024X1536") == (1024, 1536)
    assert nearest_ratio((1024, 1792), ("1:1", "9:16", "3:4")) == "9:16"
    assert retry_after_seconds({"retry-after": "7"}) == 7
    assert retry_after_seconds({"retry-after": "Wed, 21 Oct 2015 07:28:00 GMT"}) == 0
    assert retry_after_seconds({}) is None and retry_after_seconds({"retry-after": "soon"}) is None
    with pytest.raises(CustomLLMError):
        read_images("C:/secret.png")
