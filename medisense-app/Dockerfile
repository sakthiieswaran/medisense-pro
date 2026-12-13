FROM node:24-slim

WORKDIR /app

# Install production server dependencies cleanly
COPY server/package.json server/package-lock.json ./server/
RUN npm --prefix server ci --omit=dev

# Copy shared clinical interaction rules referenced by server/interactions.js
COPY src/data/interactions.js ./src/data/interactions.js
COPY server ./server

# Ensure durable volume mount point permissions for non-root node user
RUN mkdir -p /data/uploads /data/backups && chown -R node:node /app /data

USER node

ENV NODE_ENV=production
ENV PORT=4000
ENV DATA_DIR=/data
ENV ENABLE_DEMO_ACCOUNTS=false

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/index.js"]
