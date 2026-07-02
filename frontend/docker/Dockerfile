FROM node:22-alpine AS builder
WORKDIR /app
ARG ANGULAR_BUILD_CONFIGURATION=development
ARG HERMES_MODULES_SYNC_MODE=local
ARG HERMES_MODULES_ASSET_BASE_URL=http://hermes:7200/api
ARG HERMES_MODULES_ARTIFACT_BASE_URL=http://hermes-minio:9000
ENV HERMES_MODULES_SYNC_MODE=${HERMES_MODULES_SYNC_MODE}
ENV HERMES_MODULES_ASSET_BASE_URL=${HERMES_MODULES_ASSET_BASE_URL}
ENV HERMES_MODULES_ARTIFACT_BASE_URL=${HERMES_MODULES_ARTIFACT_BASE_URL}

COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

COPY . .
RUN npm run generate:modules && npx ng build --configuration ${ANGULAR_BUILD_CONFIGURATION} --output-hashing=all

# ── Server ────────────────────────────────────────────────────────────────────
FROM nginx:1.27-alpine

RUN rm /etc/nginx/conf.d/default.conf

RUN <<'EOF' tee /etc/nginx/conf.d/default.conf
server {
    listen 80;
    server_name _;

    root /usr/share/nginx/html;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    location ~* \.(js|css|woff2?|ttf|eot|svg|ico|png|jpg|jpeg|gif|webp)$ {
        expires 1y;
        add_header Cache-Control "public, immutable";
        access_log off;
    }

    location = /index.html {
        add_header Cache-Control "no-store, no-cache, must-revalidate";
    }

    gzip on;
    gzip_vary on;
    gzip_proxied any;
    gzip_min_length 1024;
    gzip_types text/plain text/css text/javascript application/javascript application/json image/svg+xml;
}
EOF

COPY --from=builder /app/dist/llm_web_server/browser /usr/share/nginx/html

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
