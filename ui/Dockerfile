# =======================================================
# Stage 1: Build mã nguồn React UI bằng Vite & TypeScript
# =======================================================
FROM node:22-alpine AS builder

WORKDIR /app

# Tận dụng cơ chế layer cache của Docker cho node_modules
COPY package*.json ./
RUN npm ci

# Sao chép toàn bộ mã nguồn Frontend và tiến hành biên dịch
COPY . .
RUN npm run build

# =======================================================
# Stage 2: Phục vụ ứng dụng qua Nginx non-root (Unprivileged)
# =======================================================
FROM nginxinc/nginx-unprivileged:alpine

# Cập nhật toàn bộ gói Alpine mới nhất để vá các CVE đã có fix (brotli, curl, libxml2, musl, zlib...)
USER root
RUN apk upgrade --no-cache

# Sao chép thư mục dist đã biên dịch vào thư mục phục vụ web của Nginx (UID/GID 101 = nginx)
COPY --chown=101:101 --from=builder /app/dist /usr/share/nginx/html

# Sao chép cấu hình Nginx
COPY --chown=101:101 nginx.conf /etc/nginx/conf.d/default.conf

USER 101

EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1

CMD ["nginx", "-g", "daemon off;"]
