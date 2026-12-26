# UMA Management — production image (Amazon ECS / Fargate, or any Docker host).
# Build from the repository root:  docker build -t uma-management .
FROM node:22-alpine AS build
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/ ./
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production PORT=8080 WEB_DIR=/app/web
WORKDIR /app
COPY --from=build /app/server/node_modules ./server/node_modules
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/server/package.json ./server/package.json
COPY web/ ./web/
# Never ship local backups or notes in the image.
RUN rm -f web/app.js.before-* && addgroup -S uma && adduser -S uma -G uma
USER uma
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
CMD ["node", "server/dist/src/main.js"]
