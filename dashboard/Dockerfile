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
COPY --from=build /repo/dashboard/.next/standalone ./
COPY --from=build /repo/dashboard/.next/static ./dashboard/.next/static
USER node
EXPOSE 3100
CMD ["node", "dashboard/server.js"]
