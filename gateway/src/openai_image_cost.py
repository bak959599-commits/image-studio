"""Output tokens of GPT Image models for any size and quality.

Port of the calculator embedded in OpenAI's image generation guide ("Calculating costs"), read on 2026-12-23.
tests/token_vectors.json pins it to the token table OpenAI prints in the same section and to real billed requests.
It estimates image output only: prompt text, input images and streamed partial images are billed on top.

The parameters are published as pricing.token_model, so the web app can price any size without knowing the vendor.
Its implementation (app/lib/token-model.ts) is tested against the same vectors.
"""

import math

_BASE = {"low": 16, "medium": 24, "high": 48, "xhigh": 64, "max": 96}
EDGE_PATCHES = {
    "gpt-image-2": {"low": 16, "medium": 48, "high": 96},
    "gpt-image-2.5": _BASE,
    "gpt-image-2.6": _BASE,
}
SCALE = {"gpt-image-2.6": {"low": 4.2, "medium": 3.3, "high": 1, "xhigh": 1, "max": 1}}


def token_model(family: str) -> dict:
    """The formula's parameters. `kind` names the algorithm in patch_tokens, rounding included."""
    model = {
        "kind": "gpt_image_patches",
        "edge_patches": dict(EDGE_PATCHES[family]),
        "pixel_offset": 2_000_000,
        "pixel_divisor": 4_000_000,
    }
    return {**model, "scale": dict(SCALE[family])} if family in SCALE else model


def patch_tokens(model: dict, quality: str, width: int, height: int) -> int:
    long_edge = model["edge_patches"][quality]
    exact = long_edge / (max(width, height) / min(width, height))
    whole = math.floor(exact)
    short_edge = whole + whole % 2 if exact - whole == 0.5 else math.floor(exact + 0.5)
    tokens = math.ceil(long_edge * short_edge * (model["pixel_offset"] + width * height) / model["pixel_divisor"])
    return math.ceil(tokens * model.get("scale", {}).get(quality, 1))


def output_tokens(family: str, quality: str, width: int, height: int) -> int:
    return patch_tokens(token_model(family), quality, width, height)


def per_image(family: str, sizes: list[str], usd_per_mtok: float) -> list[dict]:
    rows = []
    for quality in EDGE_PATCHES[family]:
        for size in sizes:
            width, height = map(int, size.split("x"))
            usd = output_tokens(family, quality, width, height) * usd_per_mtok / 1_000_000
            rows.append({"quality": quality, "size": size, "usd": round(usd, 6)})
    return rows
