# Official LiteLLM proxy, stable release (plain x.y.z tags are the stable channel), pinned by digest.
FROM ghcr.io/berriai/litellm:v1.115.0@sha256:985c86adab944dc7d8dc88ff8a1b8d325c221b196c965ab1747f29eb5a33fc07

COPY --chown=65532:0 catalogue.yaml src/*.py /opt/imagestudio/

# Our modules first; /app is the base image's own PYTHONPATH.
ENV PYTHONPATH=/opt/imagestudio:/app \
    GATEWAY_CONFIG_PATH=/tmp/imagestudio/config.yaml \
    DISABLE_ADMIN_UI=True

# Fail the build, not the deployment, if a file or the interpreter is not where we expect it.
RUN ["/app/.venv/bin/python", "-c", "import render_config, firefly_adaptor, direct_adaptors; render_config.render({})"]

# Same unprivileged user as the base image.
USER 65532:65532
EXPOSE 4000

# Needs no credentials and calls no provider.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["/app/.venv/bin/python", "-c", "import urllib.request as u; u.urlopen('http://127.0.0.1:4000/health/liveliness', timeout=4)"]

ENTRYPOINT ["/app/.venv/bin/python", "/opt/imagestudio/start.py"]
