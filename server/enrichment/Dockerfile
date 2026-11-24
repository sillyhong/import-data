# The Playwright release fixes its bundled browser revision and Linux dependencies.
# Pin this image to a registry digest as part of a production release promotion.
FROM mcr.microsoft.com/playwright:v1.64.1-noble

ENV NODE_ENV=production \
    LEAD_STORE_MODE=file \
    LEAD_STATE_DIR=/data \
    LEAD_BROWSER_ENABLED=true \
    LEAD_BROWSER_EXECUTABLE=/usr/local/bin/enrichment-chromium \
    LEAD_ALLOW_PAID_ENRICHMENT=false \
    LEAD_ALLOW_EMAIL_VERIFICATION=false

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund \
    && node -e 'require("fs").symlinkSync(require("playwright-core").chromium.executablePath(), "/usr/local/bin/enrichment-chromium")' \
    && test -x /usr/local/bin/enrichment-chromium \
    && mkdir -p /data /input \
    && chown pwuser:pwuser /data /input /app
COPY --chown=pwuser:pwuser . .
USER pwuser
ENTRYPOINT ["node", "cli.js"]
CMD ["doctor"]
