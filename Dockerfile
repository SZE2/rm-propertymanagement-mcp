# Hosted Rent Manager MCP (docs/WEB.md). Node (web server) + Python standard library (the engine, during the bridge).
# The build context is filtered by .dockerignore to an explicit allowlist: no .env, .token_cache.json, local/ or out/ can get in.
FROM node:26-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates && rm -rf /var/lib/apt/lists/* \
 && useradd --system --create-home --uid 10001 app
WORKDIR /app
COPY web/package.json web/package-lock.json web/
RUN cd web && npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server.py rm.py spec_index.py mcp_skills.py concepts.json report_keywords.json ./
COPY recipes recipes
COPY skills skills
# API structure only (controllers, models, enums, report definitions); checked for company and tenant data before it ships
COPY spec spec
COPY web/src web/src
# the MCP Apps table card: one self-contained HTML file (a failed build fails the image)
RUN cd web && node src/cards/build.mjs
# files keep their mode from the build machine (spec/ is private there): code and API structure readable, nothing writable
RUN chmod -R a+rX,go-w /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 PYTHON=python3 \
    RM_WEB_STATE=/data/state RM_WEB_DATA=/tmp/rmweb RM_WEB_TRUST_PROXY=1
EXPOSE 8080
# Node may use 6 GB of the 8 GB container (a 20,000-row answer can take ~350 MB; RM_WEB_MAX_CALLS=6 at once).
# The volume (all of it belongs to this service) is mounted as root: give it to the app user, then drop root for the server.
CMD ["sh", "-c", "mkdir -p /data/state && chown -R app:app /data && chmod 700 /data /data/state && exec setpriv --reuid=app --regid=app --init-groups node --max-old-space-size=6144 web/src/main.ts"]
