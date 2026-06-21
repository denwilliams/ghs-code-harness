# Autonomous GitHub agent harness.
FROM node:24-bookworm-slim

# git + gh CLI + certs (gh authenticates git pushes; agent runs git/build/test).
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates git gnupg ripgrep \
  && mkdir -p -m 755 /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
       -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
       > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install deps first for layer caching.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
  && npm install --no-save tsx@^4

# Chromium + its system libraries for screenshot capture (Playwright).
RUN npx playwright install --with-deps chromium

# bun — many target repos use it as their runtime / package manager for the dev
# server the screenshot step boots.
RUN npm install -g bun

COPY tsconfig.json ./
COPY src ./src

# Single state root: clones, dedupe state, and Pi credentials all live under
# /data, so the container needs exactly one volume mount (-v ./data:/data).
RUN mkdir -p /data
ENV DATA_DIR=/data \
    NODE_NO_WARNINGS=1

CMD ["npx", "tsx", "src/index.ts"]
