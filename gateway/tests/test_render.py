import re

import pytest
import yaml

import render_config
from render_config import render, split_models

CATALOGUE = yaml.safe_load(render_config.CATALOGUE.read_text(encoding="utf-8"))


def names(config):
    return [m["model_name"] for m in config["model_list"]]


def test_no_credentials_means_no_models():
    config = render({"LITELLM_MASTER_KEY": "x"})
    assert config["model_list"] == []
    assert config["general_settings"]["master_key"] == "os.environ/LITELLM_MASTER_KEY"


def test_blank_values_count_as_absent():
    assert render({"OPENAI_API_KEY": "", "XAI_API_KEY": "  "})["model_list"] == []


@pytest.mark.parametrize("provider", CATALOGUE["providers"], ids=lambda p: p["id"])
def test_each_provider_appears_only_with_all_its_variables(provider):
    env = {name: "value" for name in provider["requires"]}
    enabled = names(render(env))
    assert enabled and all(n.startswith(provider["id"] + "/") for n in enabled)
    for missing in provider["requires"]:
        assert names(render({k: v for k, v in env.items() if k != missing})) == []


def test_secrets_are_referenced_not_written():
    env = {n: "SECRETVALUE" for p in CATALOGUE["providers"] for n in p["requires"]}
    env |= {"COMPAT_1_BASE_URL": "https://r.example/v1", "COMPAT_1_API_KEY": "SECRETVALUE", "COMPAT_1_MODELS": "m"}
    config = render(env)
    config["model_list"] = [m for m in config["model_list"] if not m["model_name"].startswith("azure/")]
    assert "SECRETVALUE" not in yaml.safe_dump(config)


def test_aliases_unique_across_the_whole_catalogue():
    env = {n: "v" for p in CATALOGUE["providers"] for n in p["requires"]}
    enabled = names(render(env))
    expected = sum(len(p.get("models", [])) for p in CATALOGUE["providers"]) + 1  # one Azure deployment
    assert len(enabled) == len(set(enabled)) == expected


def test_optional_base_only_when_set():
    params = render({"OPENAI_API_KEY": "k"})["model_list"][0]["litellm_params"]
    assert "api_base" not in params
    params = render({"OPENAI_API_KEY": "k", "OPENAI_API_BASE": "https://x"})["model_list"][0]["litellm_params"]
    assert params["api_base"] == "os.environ/OPENAI_API_BASE"


def test_models_env_adds_models():
    config = render({"FAL_AI_API_KEY": "k", "FAL_EXTRA_MODELS": "sana=fal-ai/sana"})
    added = next(m for m in config["model_list"] if m["model_name"] == "fal/sana")
    assert added["litellm_params"]["model"] == "fal_direct/fal-ai/sana"


def slot(n, **over):
    values = {"BASE_URL": "https://relay.example/v1", "API_KEY": "k", "MODELS": "gpt-image-2, fast=flux/fast"} | over
    return {f"COMPAT_{n}_{k}": v for k, v in values.items()}


def test_compat_slot():
    config = render(slot(1))
    assert names(config) == ["relay1/gpt-image-2", "relay1/fast"]
    assert config["model_list"][1]["litellm_params"] == {
        "model": "openai/flux/fast",
        "api_base": "https://relay.example/v1",
        "api_key": "os.environ/COMPAT_1_API_KEY",
        "additional_drop_params": ["response_format"],
    }


@pytest.mark.parametrize("given, expected", [("", None), ("true", True), ("false", False), ("0", False)])
def test_compat_edit_is_published_only_when_stated(given, expected):
    info = render(slot(1, EDIT=given))["model_list"][0]["model_info"]
    assert info.get("edit") is expected
    assert info["size_mode"] == "upstream"


def test_compat_any_slot_number_and_prefixes():
    assert names(render(slot(2, PREFIX="mine", MODELS="a") | slot(37, PREFIX="none", MODELS="b"))) == ["mine/a", "b"]


@pytest.mark.parametrize(
    "given, expected",
    [
        ("https://r.example", "https://r.example/v1"),
        ("https://r.example/v1/", "https://r.example/v1"),
        ("https://r.example/v1/images/generations", "https://r.example/v1"),
        ("http://10.0.0.2:3000/api", "http://10.0.0.2:3000/api"),
    ],
)
def test_compat_base_url_normalised(given, expected):
    assert render(slot(1, BASE_URL=given))["model_list"][0]["litellm_params"]["api_base"] == expected


@pytest.mark.parametrize("over", [{"API_KEY": ""}, {"MODELS": ""}, {"BASE_URL": ""}, {"BASE_URL": "relay.example"}])
def test_incomplete_compat_slot_is_skipped_with_a_warning(over, capsys):
    assert names(render(slot(1, **over) | {"XAI_API_KEY": "k"})) == ["xai/grok-imagine-image-2.0"]
    assert "COMPAT_1 skipped" in capsys.readouterr().err


def test_duplicate_names_keep_the_first(capsys):
    env = slot(1, PREFIX="none", MODELS="same") | slot(2, PREFIX="none", MODELS="same", BASE_URL="https://b.example/v1")
    config = render(env)
    assert names(config) == ["same"]
    assert "relay.example" in config["model_list"][0]["litellm_params"]["api_base"]
    assert "duplicate" in capsys.readouterr().err


def test_split_models():
    assert split_models(" a, b=c/d ,, ") == [("a", "a"), ("b", "c/d")]


def test_env_example_documents_every_variable():
    text = (render_config.CATALOGUE.parent / ".env.example").read_text(encoding="utf-8")
    documented = set(re.findall(r"^#?\s*([A-Z][A-Z0-9_]+)=", text, re.M))
    used = set()
    for p in CATALOGUE["providers"]:
        used |= set(p["requires"]) | set(p.get("env_params", {}).values())
        used |= {p["models_env"]["name"]} if "models_env" in p else set()
    for file in render_config.CATALOGUE.parent.glob("src/*.py"):
        used |= set(re.findall(r'"((?:FIREFLY|GATEWAY|DIRECT|LITELLM)_[A-Z_]+)"', file.read_text(encoding="utf-8")))
    assert used - documented == set()
