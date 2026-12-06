# Build from the repository root: docker build -f dashboard/Dockerfile .
FROM node:22-alpine AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY dashboard/package.json dashboard/
RUN pnpm install --frozen-lockfile --filter tether-dashboard...
COPY src/events.ts src/events.ts
COPY dashboard dashboard
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter tether-dashboard build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3100 HOSTNAME=0.0.0.0
# RDS for Postgres 16 forces TLS. Trust Amazon's RDS CA bundle so PGSSLMODE=verify-full
# checks the certificate and hostname instead of disabling verification.
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/rds-global-bundle.pem
COPY --from=build /repo/dashboard/.next/standalone ./
COPY --from=build /repo/dashboard/.next/static ./dashboard/.next/static
USER node
EXPOSE 3100
CMD ["node", "dashboard/server.js"]
