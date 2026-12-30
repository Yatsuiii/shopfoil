FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3456

# Zero external runtime dependencies: copy only ESM source and assets owned by non-root user.
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node packages/core ./packages/core
COPY --chown=node:node packages/shopify-graphql ./packages/shopify-graphql
COPY --chown=node:node apps/shopify-admin ./apps/shopify-admin

USER node

EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3456) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/shopify-admin/server.mjs"]
