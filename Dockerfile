# Multi-stage Dockerfile for olx-mcp-light
# Ultra-lightweight, zero-browser Model Context Protocol (MCP) server for OLX marketplaces

# Stage 1: builder
FROM node:24-alpine AS builder

WORKDIR /app

# Copy dependency manifests and build configurations
COPY package.json package-lock.json tsconfig.json tsup.config.ts ./
COPY src/ ./src/

# Install dependencies, compile TypeScript to dist/index.js, and prune devDependencies
RUN npm ci --ignore-scripts \
    && npm run build \
    && npm prune --omit=dev

# Stage 2: runner
FROM node:24-alpine AS runner

LABEL org.opencontainers.image.source="https://github.com/Eithoo/olx-mcp-light" \
      io.modelcontextprotocol.server.name="io.github.Eithoo/olx-mcp-light"

WORKDIR /app

# Configure production environment variables
ENV NODE_ENV=production \
    OLX_AUTH_PATH=/home/node/.olx/auth.json

# Create credentials directory with restricted permissions owned by the unprivileged node user
RUN mkdir -p /home/node/.olx \
    && chown -R node:node /home/node/.olx \
    && chmod 700 /home/node/.olx

# Copy package metadata, production node_modules, and compiled entrypoint from builder
COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist/index.js ./dist/index.js

# Switch to unprivileged non-root user
USER node

# Declare volume for persistent token storage across container restarts
VOLUME ["/home/node/.olx"]

# Periodically verify CLI diagnostics and runtime health
HEALTHCHECK --interval=60s --timeout=10s --start-period=5s --retries=3 CMD ["node", "dist/index.js", "--check-health"]

# Start the MCP server over stdio transport
ENTRYPOINT ["node", "dist/index.js"]
