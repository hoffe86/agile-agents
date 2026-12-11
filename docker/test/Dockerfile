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

RUN sed -i '/^Components:/a Snapshot: 20261210T000000Z' /etc/apt/sources.list.d/ubuntu.sources \
    && apt-get update -qq \
    && apt-get install -y --no-install-recommends \
        python3.12=3.12.3-1ubuntu0.18 \
        python3.12-venv=3.12.3-1ubuntu0.18 \
        curl=8.5.0-2ubuntu10.16 \
        git=1:2.43.0-1ubuntu7.5 \
        xz-utils=5.6.1+really5.4.5-1ubuntu0.4 \
        ca-certificates=20261130ubuntu0.24.04.1 \
    && apt-get clean

RUN python3.12 -m venv /opt/uv \
    && printf '%s\n' 'uv==0.13.13 --hash=sha256:282acd989aab172885143c209d8ecf3b5cce1d38a8756f243567853039f26dde' > /tmp/uv-requirements.txt \
    && /opt/uv/bin/python -m pip --isolated install --index-url https://pypi.org/simple --require-hashes --only-binary=:all: -r /tmp/uv-requirements.txt

RUN curl -fsSL https://nodejs.org/dist/v24.23.0/node-v24.23.0-linux-x64.tar.xz -o /tmp/node.tar.xz \
    && echo '2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369  /tmp/node.tar.xz' | sha256sum -c - \
    && mkdir -p /opt/node \
    && tar -xf /tmp/node.tar.xz -C /opt/node --strip-components=1

RUN curl -fsSL https://registry.npmjs.org/npm/-/npm-12.2.1.tgz -o /tmp/npm.tgz \
    && echo '6ca0a6151553fc107e60f1186d9c10d57508dcde6de31292a54d4cc4e8e8ef3de25b3281274657442d7115d10df930bb3794ddcb0681cdfd9d317189abf7b63d  /tmp/npm.tgz' | sha512sum -c - \
    && rm -rf /opt/node/lib/node_modules/npm \
    && mkdir -p /opt/node/lib/node_modules/npm \
    && tar -xzf /tmp/npm.tgz -C /opt/node/lib/node_modules/npm --strip-components=1 \
    && rm /tmp/npm.tgz

RUN curl -fsSL https://github.com/mikefarah/yq/releases/download/v4.44.3/yq_linux_amd64 -o /usr/local/bin/yq \
    && echo 'a2c097180dd884a8d50c956ee16a9cec070f30a7947cf4ebf87d5f36213e9ed7  /usr/local/bin/yq' | sha256sum -c - \
    && chmod 755 /usr/local/bin/yq \
    && curl -fsSL https://www.powershellgallery.com/api/v2/package/powershell-yaml/0.4.12 -o /tmp/powershell-yaml.zip \
    && echo '55ce432f2c3b84bb022fac85952bf3b1d5145a681faa8337e579916afb4a3b3dfb187060de9faf5b168effdc12f0c6e9b735aca5d5017154464aa01d9499ad52  /tmp/powershell-yaml.zip' | sha512sum -c - \
    && mkdir -p /usr/local/share/powershell/Modules/powershell-yaml/0.4.12 \
    && pwsh -NoProfile -Command 'Expand-Archive -LiteralPath /tmp/powershell-yaml.zip -DestinationPath /usr/local/share/powershell/Modules/powershell-yaml/0.4.12 -Force' \
    && rm /tmp/powershell-yaml.zip

WORKDIR /opt/eval
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-build --python /usr/bin/python3.12 --default-index https://pypi.org/simple

WORKDIR /repo
USER 1000:1000
