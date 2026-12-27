"""Render LiteLLM's config.yaml from catalogue.yaml plus whatever credentials are in the environment.

Secrets are never written to the file: credentials are emitted as LiteLLM `os.environ/NAME` references.

    python render_config.py [output path]
"""

import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

import yaml

from openai_image_cost import per_image, token_model

CATALOGUE = Path(__file__).with_name("catalogue.yaml")
if not CATALOGUE.exists():  # repository layout: catalogue.yaml sits next to src/
    CATALOGUE = Path(__file__).parent.parent / "catalogue.yaml"

CUSTOM_PROVIDERS = [
    {"provider": "firefly", "custom_handler": "firefly_adaptor.firefly_llm"},
    {"provider": "bfl_direct", "custom_handler": "direct_adaptors.bfl_llm"},
    {"provider": "xai_direct", "custom_handler": "direct_adaptors.xai_llm"},
    {"provider": "fal_direct", "custom_handler": "direct_adaptors.fal_llm"},
]


def warn(message: str) -> None:
    print(f"[gateway] WARNING {message}", file=sys.stderr)


def value(env, name: str) -> str:
    return (env.get(name) or "").strip()


def ref(name: str) -> str:
    return f"os.environ/{name}"


def split_models(text: str) -> list[tuple[str, str]]:
    """'a, nice=vendor/b' -> [('a', 'a'), ('nice', 'vendor/b')]"""
    pairs = []
    for item in filter(None, (part.strip() for part in text.split(","))):
        alias, _, upstream = item.partition("=")
        pairs.append((alias.strip(), upstream.strip() or alias.strip()))
    return pairs


def expand_pricing(info: dict) -> dict:
    """Replace the catalogue shorthand {estimate, sizes} with the per_image list and formula the web app reads."""
    pricing = info.get("pricing")
    if not pricing or "estimate" not in pricing:
        return info
    public = {k: v for k, v in pricing.items() if k not in ("estimate", "sizes")}
    public["per_image"] = per_image(pricing["estimate"], pricing["sizes"], pricing["output_image_per_mtok"])
    public["token_model"] = token_model(pricing["estimate"])
    return {**info, "pricing": public}


def entry(alias: str, model: str, params: dict, info: dict) -> dict:
    return {
        "model_name": alias,
        "litellm_params": {"model": model, **params},
        "model_info": {"mode": "image_generation", **expand_pricing(info)},
    }


def provider_entries(provider: dict, env) -> list[dict]:
    if not all(value(env, name) for name in provider["requires"]):
        return []
    params = {
        **provider.get("params", {}),
        **{param: ref(name) for param, name in provider.get("env_params", {}).items() if value(env, name)},
    }
    shared = {"provider": provider["id"], "provider_label": provider["label"], **provider.get("info", {})}
    out = []
    for m in provider.get("models", []):
        info = {**shared, "edit": m.get("edit", False), **m.get("info", {})}
        out.append(entry(f"{provider['id']}/{m['alias']}", m["model"], {**params, **m.get("params", {})}, info))
    extra = provider.get("models_env")
    if extra:
        for alias, upstream in split_models(value(env, extra["name"])):
            info = {**shared, "edit": extra.get("edit", False)}
            model = extra["model"].format(name=upstream)
            out.append(entry(f"{provider['id']}/{alias}", model, {**params, **extra.get("params", {})}, info))
    return out


def compat_entries(env) -> list[dict]:
    slots = sorted({int(m[1]) for k in env if (m := re.fullmatch(r"COMPAT_(\d+)_(BASE_URL|API_KEY|MODELS)", k))})
    out = []
    for slot in slots:
        base, key, models = (value(env, f"COMPAT_{slot}_{part}") for part in ("BASE_URL", "API_KEY", "MODELS"))
        if not (base or key or models):
            continue
        if not (base and key and models):
            warn(f"COMPAT_{slot} skipped: BASE_URL, API_KEY and MODELS must all be set")
            continue
        parsed = urlparse(base)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            warn(f"COMPAT_{slot} skipped: BASE_URL must start with http:// or https://")
            continue
        base = base.rstrip("/")
        for suffix in ("/images/generations", "/images/edits", "/chat/completions"):
            base = base.removesuffix(suffix)
        if not urlparse(base).path:
            base += "/v1"
        prefix = value(env, f"COMPAT_{slot}_PREFIX") or f"relay{slot}"
        prefix = "" if prefix.lower() == "none" else prefix.strip("/") + "/"
        info = {
            "provider": f"compat_{slot}",
            "provider_label": value(env, f"COMPAT_{slot}_LABEL") or prefix.strip("/") or f"Relay {slot}",
            "size_mode": "upstream",
        }
        # A relay mixes models that can and cannot edit, so `edit` is published only when the owner states it
        # for the slot. Left unset, the web app decides per model from the model's name.
        edit = value(env, f"COMPAT_{slot}_EDIT").lower()
        if edit:
            info["edit"] = edit not in ("false", "0", "no")
        for alias, upstream in split_models(models):
            params = {
                "api_base": base,
                "api_key": ref(f"COMPAT_{slot}_API_KEY"),
                # Relays in front of GPT Image reject it; without it they answer url or b64_json as they please.
                "additional_drop_params": ["response_format"],
            }
            out.append(entry(prefix + alias, f"openai/{upstream}", params, info))
    return out


def render(env, catalogue: dict | None = None) -> dict:
    catalogue = catalogue or yaml.safe_load(CATALOGUE.read_text(encoding="utf-8"))
    candidates = compat_entries(env)
    for provider in catalogue["providers"]:
        candidates += provider_entries(provider, env)

    models, seen = [], set()
    for item in candidates:
        # LiteLLM would silently load-balance between two deployments sharing a name.
        if item["model_name"] in seen:
            warn(f"duplicate model name {item['model_name']!r} ignored; give one slot another PREFIX or alias")
            continue
        seen.add(item["model_name"])
        models.append(item)

    return {
        "model_list": models,
        "litellm_settings": {
            "custom_provider_map": CUSTOM_PROVIDERS,
            "drop_params": True,
            "request_timeout": float(value(env, "GATEWAY_REQUEST_TIMEOUT") or 600),
            "turn_off_message_logging": True,
        },
        "router_settings": {
            # An image request that timed out may already have been billed, so nothing is retried by default.
            "num_retries": int(value(env, "GATEWAY_NUM_RETRIES") or 0),
            # Each alias has one deployment: a cooldown would take the model down for everybody.
            "disable_cooldowns": True,
        },
        "general_settings": {"master_key": ref("LITELLM_MASTER_KEY")},
    }


def write(path: Path, env=os.environ) -> dict:
    config = render(env)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(config, sort_keys=False, allow_unicode=True), encoding="utf-8")
    names = [m["model_name"] for m in config["model_list"]]
    print(f"[gateway] {len(names)} model(s) enabled: {', '.join(names) or 'none - no credentials found'}", flush=True)
    return config


if __name__ == "__main__":
    write(Path(sys.argv[1] if len(sys.argv) > 1 else "config.yaml"))
