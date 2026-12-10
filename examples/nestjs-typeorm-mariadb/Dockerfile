# Builds the example app from the monorepo (build context: repository root).
FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages ./packages
COPY examples/nestjs-typeorm-mariadb ./examples/nestjs-typeorm-mariadb
COPY tests/e2e/package.json ./tests/e2e/package.json
RUN npm ci --no-audit --no-fund --ignore-scripts \
 && npm run build \
 && npm run build -w sqlorbit-example-nestjs-typeorm-mariadb

FROM node:22-bookworm-slim
ENV NODE_ENV=development
WORKDIR /repo
COPY --from=build /repo /repo
USER node
EXPOSE 3000
CMD ["node", "examples/nestjs-typeorm-mariadb/dist/main.js"]
