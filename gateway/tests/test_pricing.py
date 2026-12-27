import json
from pathlib import Path

import pytest

from openai_image_cost import output_tokens, patch_tokens, token_model
from render_config import render
from test_render import CATALOGUE

# Shared with the web app: app/tests/token-model.test.ts reads the same file.
#   documented  "Estimated output tokens and Standard cost per image" in OpenAI's image generation guide, 2026-12-23
#   billed      output tokens OpenAI reported for real requests
#   computed    this port's result for sizes that exercise the rounding rules, to keep both implementations equal
VECTORS = json.loads(Path(__file__).with_name("token_vectors.json").read_text(encoding="utf-8"))

ENTRIES = render({n: "v" for p in CATALOGUE["providers"] for n in p["requires"]})["model_list"]
OPENAI = [e for e in ENTRIES if e["model_name"].startswith("openai/")]
NUMBERS = ("min_pixels", "max_pixels", "max_side", "side_multiple", "max_aspect_ratio", "max_reference_images")


@pytest.mark.parametrize("source", ["documented", "billed", "computed"])
def test_formula_matches_the_shared_vectors(source):
    rows = [v for v in VECTORS["vectors"] if v["source"] == source]
    assert rows
    for v in rows:
        assert output_tokens(v["family"], v["quality"], v["width"], v["height"]) == v["tokens"], v


def test_published_formula_is_the_one_in_the_vectors():
    assert VECTORS["token_models"] == {f: token_model(f) for f in VECTORS["token_models"]}
    published = {e["model_name"]: e["model_info"]["pricing"]["token_model"] for e in OPENAI}
    assert published["openai/gpt-image-2.6-sunburst"] == VECTORS["token_models"]["gpt-image-2.6"]
    assert published["openai/gpt-image-2.5-flare"] == VECTORS["token_models"]["gpt-image-2.5"]
    assert published["openai/gpt-image-2"] == VECTORS["token_models"]["gpt-image-2"]


@pytest.mark.parametrize("entry", OPENAI, ids=lambda e: e["model_name"])
def test_token_model_and_per_image_agree(entry):
    pricing = entry["model_info"]["pricing"]
    assert set(pricing["token_model"]["edge_patches"]) == set(entry["model_info"]["qualities"]) - {"auto"}
    for row in pricing["per_image"]:
        tokens = patch_tokens(pricing["token_model"], row["quality"], *map(int, row["size"].split("x")))
        assert row["usd"] == pytest.approx(tokens * pricing["output_image_per_mtok"] / 1e6, abs=1e-6)


@pytest.mark.parametrize("entry", OPENAI, ids=lambda e: e["model_name"])
def test_openai_pricing_covers_every_quality_and_only_legal_sizes(entry):
    info = entry["model_info"]
    rows = info["pricing"]["per_image"]
    assert {r["quality"] for r in rows} == set(info["qualities"]) - {"auto"}
    assert len({(r["quality"], r["size"]) for r in rows}) == len(rows)
    for row in rows:
        w, h = map(int, row["size"].split("x"))
        assert w % info["side_multiple"] == h % info["side_multiple"] == 0 and max(w, h) <= info["max_side"]
        assert info["min_pixels"] <= w * h <= info["max_pixels"]
        assert max(w, h) / min(w, h) <= info["max_aspect_ratio"] and 0 < row["usd"] < 1
    assert "sizes" not in info  # any legal size is accepted, so no list is published


def test_openai_rates_match_litellm():
    """The cost header uses LiteLLM's rates; the web app shows ours. They must not drift apart."""
    import litellm

    for entry in OPENAI:
        ours = entry["model_info"]["pricing"]
        theirs = litellm.model_cost[entry["litellm_params"]["model"].removeprefix("openai/")]
        assert ours["input_text_per_mtok"] == pytest.approx(theirs["input_cost_per_token"] * 1e6)
        assert ours["input_image_per_mtok"] == pytest.approx(theirs["input_cost_per_image_token"] * 1e6)
        assert ours["output_image_per_mtok"] == pytest.approx(theirs["output_cost_per_image_token"] * 1e6)


@pytest.mark.parametrize("entry", ENTRIES, ids=lambda e: e["model_name"])
def test_metadata_has_the_agreed_shape(entry):
    info = entry["model_info"]
    assert all(isinstance(info[k], int) and info[k] > 0 for k in NUMBERS if k in info)
    assert all(isinstance(q, str) for q in info.get("qualities", []))
    assert "estimate" not in info.get("pricing", {})
    for size in info.get("sizes", []):
        assert size == "auto" or all(part.isdigit() for part in size.split("x"))
