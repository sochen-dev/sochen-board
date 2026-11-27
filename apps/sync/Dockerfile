# The Sochen Board team relay. Build from the repository root:
#   docker build -f apps/sync/Dockerfile -t sochen-sync .
#   docker run -d -p 8787:8787 -v sochen-sync:/data sochen-sync
FROM node:24-slim
WORKDIR /app
COPY apps/sync/package.json ./package.json
COPY apps/sync/src ./src
ENV SOCHEN_SYNC_HOST=0.0.0.0 \
    SOCHEN_SYNC_PORT=8787 \
    SOCHEN_SYNC_DB=/data/sochen-sync.db \
    NODE_ENV=production
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "src/main.mjs"]
