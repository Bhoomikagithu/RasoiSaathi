FROM node:22-slim AS node_base
FROM ghcr.io/astral-sh/uv:latest AS uv_base

FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    BIND_HOST=0.0.0.0 \
    PORT=8080 \
    ADK_BACKEND_URL=http://127.0.0.1:8000

COPY --from=node_base /usr/local/bin/node /usr/local/bin/node
COPY --from=node_base /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=uv_base /uv /usr/local/bin/uv
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && apt-get update && apt-get install -y --no-install-recommends \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY backend/requirements.txt ./backend/requirements.txt
RUN uv pip install --system --no-cache -r backend/requirements.txt

COPY frontend/package.json frontend/package-lock.json ./frontend/
RUN npm --prefix frontend ci --include=dev

COPY Agent ./Agent
COPY Database ./Database
COPY backend ./backend
COPY frontend ./frontend

RUN npm --prefix frontend run build

ENV NODE_ENV=production

EXPOSE 8080

CMD ["bash", "-lc", "uvicorn backend.main:app --host 127.0.0.1 --port 8000 --log-level info & BACKEND_PID=$!; for i in $(seq 1 30); do curl -s http://127.0.0.1:8000/ > /dev/null 2>&1 && break; sleep 0.5; done; cd /app/frontend && node server.mjs & FRONTEND_PID=$!; trap 'kill $BACKEND_PID $FRONTEND_PID 2>/dev/null || true' SIGTERM SIGINT; wait -n $BACKEND_PID $FRONTEND_PID"]
