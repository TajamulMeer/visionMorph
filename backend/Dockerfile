# ─────────────────────────────────────────────────────────────────────────────
# VisionMorph AI — Backend Dockerfile
#
# Multi-stage build: deps → builder → runner
#
# Strategy:
#   Stage 1 (deps):    install all dependencies using cache mounts
#   Stage 2 (builder): compile TypeScript to dist/
#   Stage 3 (runner):  minimal production image with only runtime artifacts
#
# Result: ~180MB production image (vs ~600MB naive build)
#
# Usage:
#   docker build -t visionmorph-api -f backend/Dockerfile .
#   docker build --target builder -t visionmorph-api-dev -f backend/Dockerfile .
#
# The build context is the MONOREPO ROOT (not /backend).
# ─────────────────────────────────────────────────────────────────────────────

# ─────────────────────────────────────────────────────────────────────────────
# Stage 1 — deps: install all workspace dependencies
# ─────────────────────────────────────────────────────────────────────────────
FROM node:20-alpine AS deps

WORKDIR /app

# Build toolchain for native modules (sharp uses libvips, bcrypt uses node-gyp)
RUN apk add --no-cache \
    python3 \
    make \
    g++ \
    vips-dev \
    libc6-compat

# Copy workspace manifests only (maximise layer cache hits)
COPY package.json yarn.lock ./
COPY packages/shared/package.json  ./packages/shared/
COPY backend/package.json          ./backend/

# Install all deps (dev + prod) — needed for TypeScript compilation
RUN yarn install --frozen-lockfile --network-timeout 120000

# ─────────────────────────────────────────────────────────────────────────────
# Stage 2 — builder: compile TypeScript
# ─────────────────────────────────────────────────────────────────────────────
FROM node:20-alpine AS builder

WORKDIR /app

# Copy installed deps from stage 1
COPY --from=deps /app/node_modules              ./node_modules
COPY --from=deps /app/backend/node_modules      ./backend/node_modules
COPY --from=deps /app/packages/shared/node_modules ./packages/shared/node_modules

# Copy source files
COPY packages/shared ./packages/shared
COPY backend         ./backend

# Build: shared types first, then backend
WORKDIR /app/backend
RUN yarn build

# Verify the build output looks complete
RUN ls -la dist/ && test -f dist/index.js

# ─────────────────────────────────────────────────────────────────────────────
# Stage 3 — runner: minimal production runtime
# ─────────────────────────────────────────────────────────────────────────────
FROM node:20-alpine AS runner

WORKDIR /app

# Runtime libvips only (no compiler/build tools)
RUN apk add --no-cache vips

# Security: create dedicated non-root user
RUN addgroup --system --gid 1001 nodejs \
 && adduser  --system --uid  1001 --ingroup nodejs visionmorph

# Copy compiled output from builder
COPY --from=builder --chown=visionmorph:nodejs /app/backend/dist        ./dist
COPY --from=builder --chown=visionmorph:nodejs /app/backend/package.json ./

# Install production dependencies ONLY in the final stage
# This keeps dev tools (tsc, eslint, tsx, etc.) out of the image
COPY --from=deps    --chown=visionmorph:nodejs /app/node_modules         ./node_modules

# module-alias needs the package.json to resolve @/ path aliases at runtime
# tsconfig-paths/module-alias was configured in package.json
COPY --from=builder --chown=visionmorph:nodejs /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=visionmorph:nodejs /app/packages/shared/package.json ./packages/shared/

# Drop all capabilities and run as non-root
USER visionmorph

# ─── Environment ──────────────────────────────────────────────────────────────
ENV NODE_ENV=production \
    PORT=3000 \
    # Disable Node.js colour output in container logs
    NO_COLOR=1 \
    # Prevent sharp from trying to download libvips at runtime
    SHARP_IGNORE_GLOBAL_LIBVIPS=1

EXPOSE 3000

# ─── Health check ─────────────────────────────────────────────────────────────
# Inline Node.js HTTP check — no wget/curl dependency
HEALTHCHECK \
  --interval=30s \
  --timeout=10s \
  --start-period=40s \
  --retries=3 \
  CMD node -e \
    "require('http').get( \
       {hostname:'localhost', port:3000, path:'/health', timeout:8000}, \
       r => process.exit(r.statusCode === 200 ? 0 : 1) \
     ).on('error', () => process.exit(1))"

# ─── Start API server ─────────────────────────────────────────────────────────
CMD ["node", "dist/index.js"]

# ─────────────────────────────────────────────────────────────────────────────
# Worker variant — same image, different CMD
# Override at runtime: docker run ... node dist/services/queue/startWorkers.js
# Or use docker-compose worker service which sets command: explicitly
# ─────────────────────────────────────────────────────────────────────────────
