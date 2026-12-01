FROM node:24.22.1-bookworm-slim AS processor
WORKDIR /app
COPY processor/package*.json ./
RUN npm ci
COPY processor/tsconfig.json ./
COPY processor/src ./src
RUN npm run build && npm prune --omit=dev
USER node
CMD ["npm", "start"]

FROM node:24.22.1-bookworm-slim AS events
WORKDIR /app
COPY events/package*.json ./
RUN npm ci
COPY events/tsconfig.json ./
COPY events/src ./src
RUN npm run build && npm prune --omit=dev
USER node
CMD ["npm", "start"]

FROM node:24.22.1-bookworm-slim AS enabler
WORKDIR /app
RUN chown node:node /app
USER node
COPY --chown=node:node enabler/package*.json ./
RUN npm ci
COPY enabler/index.html enabler/vite.config.ts ./
COPY enabler/dev-utils ./dev-utils
COPY enabler/src ./src
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0", "--port", "3000", "--strictPort"]
