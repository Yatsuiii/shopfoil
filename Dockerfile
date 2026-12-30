FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production

# Zero external runtime dependencies: copy only the stdio MCP server and local core/simulator modules.
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node packages/core ./packages/core
COPY --chown=node:node packages/shopify-graphql ./packages/shopify-graphql
COPY --chown=node:node packages/mcp-server ./packages/mcp-server

USER node

CMD ["node", "packages/mcp-server/bin/shopfoil-mcp.mjs", "--demo"]
