"""Start the real LiteLLM proxy with a rendered config and talk to it over HTTP. Every upstream is a local mock."""

import base64
import json
import os
import socket
import subprocess
import sys
import threading
import time

import httpx
import pytest
import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

import render_config
from openai_image_cost import token_model

PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 32
B64 = base64.b64encode(PNG).decode()
KEY = "sk-smoke-0123456789abcdef"
AUTH = {"Authorization": f"Bearer {KEY}"}


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# 100 x $5 + 300 x $8 + 1449 x $30 per million tokens
USAGE = {
    "total_tokens": 1849, "input_tokens": 400, "output_tokens": 1449,
    "input_tokens_details": {"text_tokens": 100, "image_tokens": 300},
}  # fmt: skip
USAGE_USD = 0.04637


def billed(prompt):
    return {"usage": USAGE, "size": "1024x1024", "quality": "medium"} if prompt == "billed" else {}


def mock_app(base, seen):
    app = FastAPI()

    @app.post("/relay/v1/images/generations")
    async def relay_generate(request: Request):
        body = await request.json()
        seen.append(("relay.generate", body, dict(request.headers)))
        if body["prompt"] == "forbidden":
            return JSONResponse({"error": {"message": "blocked by policy", "type": "invalid_request_error"}}, 400)
        if body["prompt"] == "broken":
            return JSONResponse({"error": {"message": "upstream exploded"}}, 500)
        return {"created": 1, "data": [{"b64_json": B64}] * body.get("n", 1), **billed(body["prompt"])}

    @app.post("/relay/v1/images/edits")
    async def relay_edit(request: Request):
        form = await request.form()
        files = [await f.read() for _, f in form.multi_items() if hasattr(f, "read")]
        fields = {k: v for k, v in form.multi_items() if isinstance(v, str)}
        seen.append(("relay.edit", {"fields": fields, "files": files}, dict(request.headers)))
        return {"created": 1, "data": [{"url": f"{base}/file.png"}], **billed(fields["prompt"])}

    @app.post("/ims/token/v3")
    async def token():
        seen.append(("ims", None, {}))
        return {"access_token": "tok", "expires_in": 86399}

    @app.post("/v2/storage/image")
    async def upload(request: Request):
        seen.append(("firefly.upload", await request.body(), dict(request.headers)))
        return {"images": [{"id": "up-1"}]}

    @app.post("/v4/images/generate-async")
    async def firefly(request: Request):
        body = await request.json()
        seen.append(("firefly.v4", body, dict(request.headers)))
        if body["prompt"] == "busy":
            return JSONResponse({"error_code": "too_many_requests"}, 429, headers={"retry-after": "99999"})
        if body["prompt"] == "unsafe":
            return JSONResponse({"error_code": "prompt_unsafe"}, 451)
        return {"links": {"result": {"href": f"{base}/v3/status/1"}, "cancel": {"href": f"{base}/v3/cancel/1"}}}

    @app.get("/v3/status/1")
    async def status():
        return {"status": "succeeded", "jobId": "1", "result": {"outputs": [{"seed": 1, "image": {"url": f"{base}/file.png"}}]}}

    @app.get("/file.png")
    async def file():
        return Response(PNG, media_type="image/png")

    @app.post("/xai/images/{kind}")
    async def xai(kind: str, request: Request):
        seen.append((f"xai.{kind}", await request.json(), dict(request.headers)))
        return {"data": [{"b64_json": B64}]}

    @app.post("/fal/{path:path}")
    async def fal(path: str, request: Request):
        seen.append((f"fal:{path}", await request.json(), dict(request.headers)))
        return {"images": [{"url": f"{base}/file.png"}]}

    @app.post("/v1/flux-3.1-image")
    async def bfl(request: Request):
        seen.append(("bfl", await request.json(), dict(request.headers)))
        return {"id": "1", "polling_url": f"{base}/bfl/result"}

    @app.get("/bfl/result")
    async def bfl_result():
        return {"id": "1", "status": "Ready", "result": {"sample": f"{base}/file.png"}}

    return app


def start_proxy(tmp_path, extra):
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME", "COMSPEC", "PATHEXT"}}  # fmt: skip
    src = os.path.dirname(render_config.__file__)
    env |= {"LITELLM_MASTER_KEY": KEY, "PYTHONPATH": src, "PYTHONUTF8": "1", "DISABLE_ADMIN_UI": "True"}
    env |= {"LITELLM_LOCAL_MODEL_COST_MAP": "True"} | extra
    config = tmp_path / "config.yaml"
    render_config.write(config, env)
    port = free_port()
    log = open(tmp_path / "proxy.log", "w+", encoding="utf-8", errors="replace")
    # The console script only wraps this call; on Windows os.execvp would detach the proxy from the test.
    code = "import sys; from litellm_cli.main import proxy_server; sys.exit(proxy_server())"
    process = subprocess.Popen(
        [sys.executable, "-c", code, "--config", str(config), "--host", "127.0.0.1", "--port", str(port), "--num_workers", "1"],
        env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=os.name != "nt",
    )  # fmt: skip
    base = f"http://127.0.0.1:{port}"
    try:
        for _ in range(240):
            if process.poll() is not None:
                break
            try:
                if httpx.get(f"{base}/health/liveliness", timeout=2).status_code == 200:
                    return process, base, log
            except httpx.TransportError:
                pass
            time.sleep(0.5)
        log.seek(0)
        raise RuntimeError("proxy did not start:\n" + log.read()[-6000:])
    except BaseException:
        stop(process, log)
        raise


def stop(process, log):
    if process.poll() is None:
        if os.name == "nt":  # the venv's python.exe is a launcher with the real interpreter as its child
            subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True)
        else:
            os.killpg(process.pid, 15)
        process.wait(20)
    log.close()


class Gateway:
    def __init__(self, base, seen, log):
        self.seen, self.log = seen, log
        self.http = httpx.Client(base_url=base, headers=AUTH, timeout=60)

    def generate(self, model, prompt="a cat", **body):
        self.seen.clear()
        return self.http.post("/v1/images/generations", json={"model": model, "prompt": prompt, **body})

    def edit(self, model, images=1, **data):
        self.seen.clear()
        files = [("image" if images == 1 else "image[]", (f"{i}.png", PNG, "image/png")) for i in range(images)]
        return self.http.post("/v1/images/edits", data={"model": model, "prompt": "night"} | data, files=files)

    def call(self, name):
        return next(c for c in self.seen if c[0] == name)


@pytest.fixture(scope="module")
def gateway(tmp_path_factory):
    seen, port = [], free_port()
    base = f"http://127.0.0.1:{port}"
    server = uvicorn.Server(uvicorn.Config(mock_app(base, seen), host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    process = log = None
    try:
        process, proxy, log = start_proxy(tmp_path_factory.mktemp("proxy"), {
            "COMPAT_1_BASE_URL": f"{base}/relay/v1", "COMPAT_1_API_KEY": "relay-key", "COMPAT_1_MODELS": "gpt-image-2,odd=vendor/odd-model",
            "FIREFLY_CLIENT_ID": "cid", "FIREFLY_CLIENT_SECRET": "sec", "FIREFLY_API_BASE": base, "FIREFLY_IMS_BASE": base, "FIREFLY_RPM": "100",
            "XAI_API_KEY": "xai-key", "XAI_API_BASE": f"{base}/xai", "FAL_AI_API_KEY": "fal-key", "FAL_AI_API_BASE": f"{base}/fal",
            "OPENAI_API_KEY": "openai-key", "OPENAI_API_BASE": f"{base}/relay/v1",
            "BFL_API_KEY": "bfl-key", "BFL_API_BASE": base,
        })  # fmt: skip
        yield Gateway(proxy, seen, log)
    finally:
        if process:
            stop(process, log)
        server.should_exit = True
        thread.join(10)


def image(response):
    assert response.status_code == 200, response.text
    return response.json()["data"][0]


def test_health_is_open_and_api_is_not(gateway):
    base = str(gateway.http.base_url)
    assert httpx.get(f"{base}/health/liveliness").status_code == 200
    assert httpx.get(f"{base}/v1/models").status_code == 401
    assert httpx.get(f"{base}/v1/models", headers={"Authorization": "Bearer sk-wrong"}).status_code == 401


def test_models_lists_exactly_what_is_configured(gateway):
    ids = {m["id"] for m in gateway.http.get("/v1/models").json()["data"]}
    assert {"relay1/gpt-image-2", "relay1/odd", "firefly/image5", "xai/grok-imagine-image-2.0"} <= ids
    assert {i.split("/")[0] for i in ids} == {"relay1", "openai", "firefly", "xai", "fal", "bfl"}


def test_model_info_carries_metadata_without_secrets(gateway):
    r = gateway.http.get("/model/info")
    info = {m["model_name"]: m["model_info"] for m in r.json()["data"]}
    assert info["firefly/image5"]["edit"] is True and info["firefly/image5"]["size_mode"] == "ratio"
    assert "relay-key" not in r.text and "fal-key" not in r.text


def test_relay_generation(gateway):
    r = gateway.generate("relay1/odd", size="1024x1536", n=2, quality="high")
    assert image(r)["b64_json"] == B64 and len(r.json()["data"]) == 2
    _, body, headers = gateway.call("relay.generate")
    assert body == {"model": "vendor/odd-model", "prompt": "a cat", "size": "1024x1536", "n": 2, "quality": "high"}
    assert headers["authorization"] == "Bearer relay-key"


@pytest.mark.parametrize("count", [1, 2])
def test_relay_edit(gateway, count):
    assert image(gateway.edit("relay1/gpt-image-2", images=count, size="1024x1024", response_format="b64_json"))["url"].endswith("/file.png")
    _, body, headers = gateway.call("relay.edit")
    assert body["files"] == [PNG] * count and headers["authorization"] == "Bearer relay-key"
    assert body["fields"] == {"model": "gpt-image-2", "prompt": "night", "size": "1024x1024"}


def test_firefly_generation(gateway):
    r = gateway.generate("firefly/image5", size="1792x1024", response_format="url", background="opaque")
    assert image(r)["b64_json"] == B64
    _, body, headers = gateway.call("firefly.v4")
    assert body["aspectRatio"] == "16:9" and headers["x-model-version"] == "image5" and headers["authorization"] == "Bearer tok"
    gateway.generate("firefly/image5")
    assert not [c for c in gateway.seen if c[0] == "ims"]  # token reused


def test_firefly_edit(gateway):
    assert image(gateway.edit("firefly/image5", size="1024x1024"))["b64_json"] == B64
    assert gateway.call("firefly.upload")[1] == PNG
    assert gateway.call("firefly.v4")[1]["referenceBlobs"][0]["source"] == {"uploadId": "up-1"}


def test_direct_providers(gateway):
    assert image(gateway.generate("xai/grok-imagine-image-2.0", size="1024x1792"))["b64_json"] == B64
    assert gateway.call("xai.generations")[1]["aspect_ratio"] == "9:16"
    assert image(gateway.edit("xai/grok-imagine-image-2.0"))["b64_json"] == B64
    assert gateway.call("xai.edits")[2]["authorization"] == "Bearer xai-key"
    assert image(gateway.generate("bfl/flux-3.1-image", size="1024x1024", seed=7))["b64_json"] == B64
    assert gateway.call("bfl")[1]["seed"] == 7 and gateway.call("bfl")[2]["x-key"] == "bfl-key"
    assert image(gateway.generate("fal/kling-4", size="1024x1024"))["b64_json"] == B64
    assert gateway.call("fal:kling/v4/text-to-image")[1]["aspect_ratio"] == "1:1"
    assert image(gateway.edit("fal/kling-4", images=2))["b64_json"] == B64
    assert len(gateway.call("fal:kling/v4/image-to-image")[1]["image_urls"]) == 2


COST = "x-litellm-response-cost"


@pytest.mark.parametrize("model", ["openai/gpt-image-2.6-sunburst", "openai/gpt-image-2", "relay1/gpt-image-2"])
def test_usage_and_cost_when_the_upstream_reports_usage(gateway, model):
    for r in (gateway.generate(model, prompt="billed"), gateway.edit(model, prompt="billed")):
        image(r)
        usage = r.json()["usage"]
        assert (usage["input_tokens"], usage["output_tokens"]) == (400, 1449)
        assert usage["input_tokens_details"]["image_tokens"] == 300
        assert float(r.headers[COST]) == pytest.approx(USAGE_USD)


def test_unknown_cost_is_absent_or_zero_never_invented(gateway):
    silent = gateway.generate("openai/gpt-image-2.6-sunburst")
    assert silent.json()["usage"]["total_tokens"] == 0 and COST not in silent.headers
    assert float(gateway.edit("openai/gpt-image-2.6-sunburst").headers.get(COST, 0)) == 0
    # a name LiteLLM has no price for: usage passes through, cost does not exist
    unpriced = gateway.generate("relay1/odd", prompt="billed")
    assert unpriced.json()["usage"]["output_tokens"] == 1449 and COST not in unpriced.headers
    for model in ("firefly/image5", "xai/grok-imagine-image-2.0", "bfl/flux-3.1-image", "fal/kling-4"):
        r = gateway.generate(model)
        image(r)
        assert COST not in r.headers and r.json()["usage"]["total_tokens"] == 0


def test_openai_options_reach_the_upstream(gateway):
    options = {"size": "2048x1152", "quality": "xhigh", "background": "transparent", "output_format": "webp", "complexity": "low"}
    image(gateway.edit("openai/gpt-image-2.6-flare", **options))
    assert options.items() <= gateway.call("relay.edit")[1]["fields"].items()
    image(gateway.generate("openai/gpt-image-2.6-flare", **options))
    assert options.items() <= gateway.call("relay.generate")[1].items()


def test_model_info_publishes_limits_and_pricing(gateway):
    info = {m["model_name"]: m["model_info"] for m in gateway.http.get("/model/info").json()["data"]}
    flare = info["openai/gpt-image-2.6-flare"]
    assert flare["max_side"] == 3840 and flare["qualities"][-1] == "auto" and flare["max_reference_images"] == 16
    assert {"quality": "medium", "size": "1024x1024", "usd": 0.04347} in flare["pricing"]["per_image"]
    assert set(flare["pricing"]) == {
        "currency", "input_text_per_mtok", "input_image_per_mtok", "output_image_per_mtok", "per_image", "token_model",
    }  # fmt: skip
    assert flare["pricing"]["token_model"] == token_model("gpt-image-2.6")  # LiteLLM passes nested values through
    assert "pricing" not in info["relay1/gpt-image-2"]


def test_errors_reach_the_client_once(gateway):
    r = gateway.generate("relay1/gpt-image-2", prompt="forbidden")
    assert r.status_code == 400 and "blocked by policy" in r.json()["error"]["message"]
    r = gateway.generate("relay1/gpt-image-2", prompt="broken")
    assert r.status_code >= 500 and len(gateway.seen) == 1  # no hidden retry of a billable call
    r = gateway.generate("firefly/image5", prompt="x" * 1501)
    assert r.status_code == 400 and "1500" in r.json()["error"]["message"]
    r = gateway.generate("firefly/image5", prompt="unsafe")
    assert r.status_code == 400 and "prompt_unsafe" in r.json()["error"]["message"]
    assert gateway.generate("nope/model").status_code in (400, 404)
    assert image(gateway.generate("relay1/gpt-image-2"))  # still in rotation after failures


def test_zz_firefly_rate_limit_is_a_429(gateway):  # last: it blocks the Firefly limiter
    assert gateway.generate("firefly/image5", prompt="busy").status_code == 429


def test_proxy_starts_without_any_provider(tmp_path):
    process, base, log = start_proxy(tmp_path, {})
    try:
        r = httpx.get(f"{base}/v1/models", headers=AUTH)
        assert r.status_code == 200 and r.json()["data"] == []
    finally:
        stop(process, log)


def test_entrypoint_refuses_a_missing_master_key():
    start = os.path.join(os.path.dirname(render_config.__file__), "start.py")
    env = {k: v for k, v in os.environ.items() if k != "LITELLM_MASTER_KEY"}
    r = subprocess.run([sys.executable, start], env=env, capture_output=True, text=True, timeout=60)
    assert r.returncode != 0 and "LITELLM_MASTER_KEY" in r.stderr
