FROM node:22-alpine AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod=false

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
# RDS for Postgres 16 forces TLS. Trust Amazon's RDS CA bundle so PGSSLMODE=verify-full
# checks the certificate and hostname instead of disabling verification.
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/rds-global-bundle.pem
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
COPY migrations ./migrations
USER node
# tsx runs the TypeScript directly; there is no separate build output to drift from source.
CMD ["node", "--import", "tsx", "src/worker/main.ts"]
