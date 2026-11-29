FROM node:24-bookworm-slim

WORKDIR /app/daemon
ENV NODE_ENV=production
COPY daemon/package.json daemon/package-lock.json ./
RUN npm ci --omit=dev
COPY daemon/engine/ ./engine/
COPY daemon/services/ ./services/
COPY daemon/src/ ./src/
COPY daemon/public/ ./public/
COPY examples/checkout.test.json examples/cart-datasets.json /app/examples/
RUN mkdir /data && chown node:node /data

USER node
EXPOSE 3001
CMD ["node", "src/server.js"]
