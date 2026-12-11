FROM mcr.microsoft.com/powershell:7.5-ubuntu-24.04@sha256:042240d57ec9e47e511033b92625a8d95875ee5860af3015992c248b58a8be81

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    UV_PROJECT_ENVIRONMENT=/opt/eval-venv \
    UV_CACHE_DIR=/tmp/uv-cache \
    EVAL_REQUIRE_DEEPEVAL=1 \
    DEEPEVAL_TELEMETRY_OPT_OUT=1 \
    RUNTIME_GATE_REQUIRE_RUNNERS=1 \
    CI=true
ENV PATH="/opt/eval-venv/bin:/opt/uv/bin:/opt/node/bin:${PATH}"

RUN apt-get update -qq \
    && apt-get install -y --no-install-recommends python3.12 python3.12-venv curl git xz-utils ca-certificates \
    && apt-get clean

RUN python3.12 -m venv /opt/uv \
    && printf '%s\n' 'uv==0.13.13 --hash=sha256:282acd989aab172885143c209d8ecf3b5cce1d38a8756f243567853039f26dde' > /tmp/uv-requirements.txt \
    && /opt/uv/bin/python -m pip --isolated install --index-url https://pypi.org/simple --require-hashes --only-binary=:all: -r /tmp/uv-requirements.txt

RUN curl -fsSL https://nodejs.org/dist/v24.23.0/node-v24.23.0-linux-x64.tar.xz -o /tmp/node.tar.xz \
    && echo '2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369  /tmp/node.tar.xz' | sha256sum -c - \
    && mkdir -p /opt/node \
    && tar -xf /tmp/node.tar.xz -C /opt/node --strip-components=1 \
    && /opt/node/bin/npm install --global npm@12.2.1 --no-audit --no-fund

RUN curl -fsSL https://github.com/mikefarah/yq/releases/download/v4.44.3/yq_linux_amd64 -o /usr/local/bin/yq \
    && echo 'a2c097180dd884a8d50c956ee16a9cec070f30a7947cf4ebf87d5f36213e9ed7  /usr/local/bin/yq' | sha256sum -c - \
    && chmod 755 /usr/local/bin/yq \
    && pwsh -NoProfile -Command 'Install-Module powershell-yaml -RequiredVersion 0.4.12 -Scope AllUsers -Force -ErrorAction Stop'

WORKDIR /opt/eval
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-build --python /usr/bin/python3.12 --default-index https://pypi.org/simple

WORKDIR /opt/docs
COPY docs/site/package.json docs/site/package-lock.json ./
RUN npm ci --no-audit --no-fund

WORKDIR /repo
USER 1000:1000
