FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production VOUCH_DB=/data/vouch.db HOST=0.0.0.0
VOLUME /data
EXPOSE 8788
USER node
HEALTHCHECK CMD wget -qO- http://127.0.0.1:8788/healthz || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/index.js"]
