FROM node:22-bookworm-slim
LABEL io.modelcontextprotocol.server.name="io.github.Jasonatafricanow/nutrition-tracker-mcp"
LABEL org.opencontainers.image.source="https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP"
LABEL org.opencontainers.image.licenses="MIT"
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir /data && chown node:node /data
COPY --chown=node:node . .
ENV NODE_ENV=production DB_PATH=/data/nutrition.db
USER node
EXPOSE 3456 3457
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3456)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Auto-detects stdio MCP when run with `-i` (`!stdin.isTTY`); pass `--no-stdio` for detached HTTP-only containers.
CMD ["node", "server.js"]
