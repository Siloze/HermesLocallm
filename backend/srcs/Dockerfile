# syntax=docker/dockerfile:1.7
FROM python:3.11-slim

ARG HERMES_API_USER=hermes-api
ARG HERMES_UID=10101
ARG HERMES_GID=10101

# System packages are installed only while building the image.
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends bash ca-certificates curl passwd procps; \
    if ! getent group "${HERMES_API_USER}" >/dev/null; then groupadd --gid "${HERMES_GID}" "${HERMES_API_USER}"; fi; \
    if ! id -u "${HERMES_API_USER}" >/dev/null 2>&1; then useradd --uid "${HERMES_UID}" --gid "${HERMES_GID}" --home /var/lib/hermes/api --create-home --shell /usr/sbin/nologin "${HERMES_API_USER}"; fi; \
    rm -rf /var/lib/apt/lists/*

WORKDIR /srv/hermes/service

COPY deps/backend-python-lock.txt ./srcs/backend/deps/backend-python-lock.txt
COPY --from=deps_python_vendor . ./srcs/backend/deps/vendor/python/
COPY --from=deps_backend_python_vendor site-packages/ /usr/local/lib/python3.11/site-packages/
RUN python -m pip check

COPY . ./srcs/backend/
RUN chmod 0755 srcs/backend/entrypoint.sh

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_INDEX=1 \
    PIP_REQUIRE_VIRTUALENV=true \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    API_HOST=0.0.0.0 \
    API_PORT=7200 \
    HERMES_STATE_PATH=/var/lib/hermes \
    HERMES_HOME=/var/lib/hermes/home \
    HERMES_GATEWAY_MANAGER_ROLE=backend \
    HERMES_ARTIFACT_LOCK_PATH=/var/lib/hermes/backend-cache/locks/hermes-artifacts.lock.json \
    HERMES_ARTIFACT_CACHE_PATH=/var/lib/hermes/backend-cache \
    HERMES_CONTRACT_PATH=/var/lib/hermes/backend-cache/contracts/contract.json \
    LOG_LEVEL=INFO

EXPOSE 7200

ENTRYPOINT ["bash", "/srv/hermes/service/srcs/backend/entrypoint.sh"]
