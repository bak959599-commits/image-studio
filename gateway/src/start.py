"""Container entrypoint: render the config, then replace this process with the LiteLLM proxy."""

import os
import shutil
import sys
from pathlib import Path

import render_config

if len((os.environ.get("LITELLM_MASTER_KEY") or "").strip()) < 16:
    sys.exit("[gateway] LITELLM_MASTER_KEY must be set (at least 16 characters); refusing to start")

config = Path(os.environ.get("GATEWAY_CONFIG_PATH") or "/tmp/imagestudio/config.yaml")
render_config.write(config)

command = [
    shutil.which("litellm") or "litellm",
    "--config", str(config),
    "--host", os.environ.get("GATEWAY_HOST") or "0.0.0.0",
    "--port", os.environ.get("GATEWAY_PORT") or "4000",
    # One worker on purpose: the Firefly rate limiter and token cache live in process memory.
    "--num_workers", "1",
]  # fmt: skip
os.execvp(command[0], command)
