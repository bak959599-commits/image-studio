"""Check every catalogue entry against the installed LiteLLM: does it have a handler for what we advertise?"""

import os

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

import litellm
import pytest
from litellm.types.utils import LlmProviders
from litellm.utils import ProviderConfigManager as Configs

import direct_adaptors
import firefly_adaptor
from render_config import render
from test_render import CATALOGUE

CUSTOM = {"firefly", "bfl_direct", "xai_direct", "fal_direct"}
ENTRIES = render({n: "v" for p in CATALOGUE["providers"] for n in p["requires"]})["model_list"]


@pytest.mark.parametrize("entry", ENTRIES, ids=lambda e: e["model_name"])
def test_entry_is_served(entry):
    provider, model = entry["litellm_params"]["model"].split("/", 1)
    edit = entry["model_info"]["edit"]
    assert entry["model_info"]["size_mode"] in {"pixels", "ratio", "list", "ignored"}
    if provider == "fal_direct":
        studio = entry["litellm_params"].get("studio", {})
        assert edit == bool(studio.get("edit"))
    elif provider == "firefly":
        assert model == firefly_adaptor.V4_MODEL or model in firefly_adaptor.V3_MODELS
    elif provider in CUSTOM:
        assert provider in {"bfl_direct", "xai_direct"}
    elif provider == "bedrock":
        assert litellm.BedrockImageGeneration.get_config_class(model=model)
    else:
        kind = LlmProviders(provider)
        generation = Configs.get_provider_image_generation_config(model=model, provider=kind)
        assert generation or provider in litellm.openai_compatible_providers
        assert not edit or Configs.get_provider_image_edit_config(model=model, provider=kind)


def test_custom_provider_names_do_not_shadow_builtin_ones():
    assert not CUSTOM & {p.value for p in LlmProviders}
    assert direct_adaptors.fal_llm


def test_documented_mainland_dashscope_base_serves_both_operations():
    from render_config import CATALOGUE as path

    text = (path.parent / ".env.example").read_text(encoding="utf-8")
    base = next(line.split("=", 1)[1] for line in text.splitlines() if line.startswith("#DASHSCOPE_API_BASE="))
    kind = LlmProviders("dashscope")
    generate = Configs.get_provider_image_generation_config(model="qwen-image-3.0", provider=kind)
    edit = Configs.get_provider_image_edit_config(model="qwen-image-3.0", provider=kind)
    urls = {generate.get_complete_url(base, "k", "qwen-image-3.0", {}, {}), edit.get_complete_url("qwen-image-3.0", base, {})}
    assert len(urls) == 1 and urls.pop().startswith("https://dashscope.aliyuncs.com/")
