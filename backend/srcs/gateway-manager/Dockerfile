# syntax=docker/dockerfile:1.7
FROM python:3.11-slim

WORKDIR /srv/hermes/service

COPY deps/apt-packages.txt ./srcs/gateway-manager/deps/apt-packages.txt

# System packages are image-build dependencies, not vendored runtime payloads.
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    awk 'NF && $1 !~ /^#/' srcs/gateway-manager/deps/apt-packages.txt | xargs -r apt-get install -y --no-install-recommends; \
    rm -rf /var/lib/apt/lists/*

COPY deps/python-lock.txt ./srcs/gateway-manager/deps/python-lock.txt
COPY --from=vendor_python . ./srcs/gateway-manager/deps/vendor/python/
COPY --from=vendor_gateway_python . /usr/local/lib/python3.11/site-packages/
RUN python -m pip check

COPY --from=vendor_node_modules . /usr/local/lib/node_modules/
COPY --from=vendor_bin . /usr/local/bin/
RUN ln -sf /usr/local/lib/node_modules/.bin/agent-browser /usr/local/bin/agent-browser
RUN ln -sf /usr/local/lib/node_modules/.bin/opencode /usr/local/bin/opencode

COPY . ./srcs/gateway-manager/
RUN python srcs/gateway-manager/deps/apply-gateway-python-patches.py /usr/local/lib/python3.11/site-packages
RUN chmod 0755 srcs/gateway-manager/entrypoint.sh
RUN chmod 0755 /usr/local/bin/himalaya
RUN chmod 0755 /usr/local/bin/hermes-opencode
RUN chmod 0755 /usr/local/bin/hermes-office
RUN /usr/local/bin/opencode --version
RUN /usr/local/bin/hermes-opencode --version
RUN /usr/local/bin/hermes-office --help >/dev/null
ENV NODE_PATH=/usr/local/lib/node_modules

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_INDEX=1 \
    PIP_REQUIRE_VIRTUALENV=true \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    NPM_CONFIG_OFFLINE=true \
    NPM_CONFIG_AUDIT=false \
    NPM_CONFIG_FUND=false \
    GATEWAY_MANAGER_HOST=0.0.0.0 \
    GATEWAY_MANAGER_PORT=7210 \
    HERMES_WHISPERX_URL=https://youtube.fr \
    HERMES_STATE_PATH=/var/lib/hermes \
    HERMES_HOME=/var/lib/hermes/home \
    HERMES_GATEWAY_MANAGER_ROLE=service \
    HERMES_ARTIFACT_LOCK_PATH=/var/lib/hermes/gateway-manager-cache/locks/hermes-artifacts.lock.json \
    HERMES_ARTIFACT_CACHE_PATH=/var/lib/hermes/gateway-manager-cache \
    HERMES_CONTRACT_PATH=/var/lib/hermes/gateway-manager-cache/contracts/contract.json \
    AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium \
    HERMES_ALLOW_RUNTIME_PIP_INSTALL=false \
    LOG_LEVEL=INFO

EXPOSE 7210

ENTRYPOINT ["bash", "/srv/hermes/service/srcs/gateway-manager/entrypoint.sh"]
