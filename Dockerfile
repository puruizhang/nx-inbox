FROM node:20-alpine AS build
# 中国大陆服务器构建时可用镜像源加速（默认保持官方源，CI 不受影响）：
#   docker build --build-arg ALPINE_MIRROR=mirrors.tuna.tsinghua.edu.cn \
#                --build-arg NPM_REGISTRY=https://registry.npmmirror.com .
ARG ALPINE_MIRROR=dl-cdn.alpinelinux.org
RUN sed -i "s|https://dl-cdn.alpinelinux.org|https://${ALPINE_MIRROR}|g" /etc/apk/repositories \
    && apk add --no-cache python3 make g++
WORKDIR /app
COPY package*.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN npm config set registry "$NPM_REGISTRY" && npm ci --omit=optional
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:20-alpine AS web-build
ARG VITE_BASE=/nx-inbox/
ENV VITE_BASE=${VITE_BASE}
WORKDIR /app/web
COPY web/package*.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN npm config set registry "$NPM_REGISTRY" && npm ci
COPY src/contract /app/src/contract
COPY web ./
RUN npm run build

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /app/dist ./dist
COPY --from=web-build /app/web/dist ./web/dist
COPY deploy/backup.sh deploy/restore.sh ./deploy/
RUN mkdir -p /var/lib/nx-inbox && chown -R node:node /app /var/lib/nx-inbox && chmod 700 /var/lib/nx-inbox && chmod 755 /app/deploy/backup.sh /app/deploy/restore.sh
USER node
EXPOSE 8000
CMD ["node", "dist/server.js"]
