# Build context: monorepo root (Coolify deploys from repo root)

# ── Stage 0: The live bar (SCROLLR-310) ─────────────────────────
# The desktop app's own ticker, built for the web (desktop/embed.html,
# `vite build --mode embed`), served at /bar/ and framed by the site.
# Only what that build reads is copied; it reads no .env.
FROM node:22-alpine AS bar

WORKDIR /app/desktop
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY desktop/package.json desktop/package-lock.json ./
RUN npm ci
COPY myscrollr.com/scripts/ensure-motion-plus.mjs /app/myscrollr.com/scripts/ensure-motion-plus.mjs
RUN --mount=type=secret,id=MOTION_PLUS_TOKEN,required=true \
    MOTION_PLUS_TOKEN="$(cat /run/secrets/MOTION_PLUS_TOKEN)" npm run prebuild
COPY desktop/embed.html desktop/vite.config.ts desktop/tsconfig.json ./
COPY desktop/public ./public
COPY desktop/scripts ./scripts
COPY desktop/src ./src
RUN npx vite build --mode embed

# ── Stage 1: Build ──────────────────────────────────────────────
FROM node:22-alpine AS builder

WORKDIR /app

# Copy package files first for better layer caching
COPY myscrollr.com/package.json myscrollr.com/package-lock.json* ./myscrollr.com/

# Install dependencies
WORKDIR /app/myscrollr.com
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci

# Copy the rest of the frontend source
WORKDIR /app
COPY myscrollr.com/ ./myscrollr.com/

# Accept build-time env vars
# Optional: raises the GitHub API rate limit for scripts/fetch-releases.mjs
# during prebuild (shared CI runner IPs exhaust the anonymous 60/hr).
# Builder-stage only; the final image is a separate stage.
ARG GITHUB_TOKEN
# Propagates the CI signal INTO the build. Without it every container
# build looks like local dev to the prebuild scripts, so
# fetch-latest-version.mjs took its offline fallback and shipped a
# download button advertising 1.0.18 (2026-09-01). The script has a
# guard that exits non-zero in CI precisely to stop that; the guard was
# fine, it just never saw CI=true.
ARG CI
# Motion+ is supplied as a BuildKit secret, never an image build argument.
ARG VITE_API_URL
ARG VITE_LOGTO_ENDPOINT
ARG VITE_LOGTO_APP_ID
ARG VITE_LOGTO_RESOURCE
ARG VITE_STRIPE_PUBLISHABLE_KEY
ARG VITE_STRIPE_PRICE_MONTHLY
ARG VITE_STRIPE_PRICE_ANNUAL
ARG VITE_STRIPE_PRICE_PRO_MONTHLY
ARG VITE_STRIPE_PRICE_PRO_ANNUAL
ARG VITE_STRIPE_PRICE_ULTIMATE_MONTHLY
ARG VITE_STRIPE_PRICE_ULTIMATE_ANNUAL
ARG VITE_POSTHOG_KEY
# Sentry — VITE_SENTRY_DSN is baked into the bundle. SENTRY_AUTH_TOKEN
# and SENTRY_ORG are read by @sentry/vite-plugin to upload source maps
# during the build. If unset, the plugin disables itself (no upload).
ARG VITE_SENTRY_DSN
ARG SENTRY_AUTH_TOKEN
ARG SENTRY_ORG
ENV VITE_API_URL=${VITE_API_URL}
ENV VITE_LOGTO_ENDPOINT=${VITE_LOGTO_ENDPOINT}
ENV VITE_LOGTO_APP_ID=${VITE_LOGTO_APP_ID}
ENV VITE_LOGTO_RESOURCE=${VITE_LOGTO_RESOURCE}
ENV VITE_STRIPE_PUBLISHABLE_KEY=${VITE_STRIPE_PUBLISHABLE_KEY}
ENV VITE_STRIPE_PRICE_MONTHLY=${VITE_STRIPE_PRICE_MONTHLY}
ENV VITE_STRIPE_PRICE_ANNUAL=${VITE_STRIPE_PRICE_ANNUAL}
ENV VITE_STRIPE_PRICE_PRO_MONTHLY=${VITE_STRIPE_PRICE_PRO_MONTHLY}
ENV VITE_STRIPE_PRICE_PRO_ANNUAL=${VITE_STRIPE_PRICE_PRO_ANNUAL}
ENV VITE_STRIPE_PRICE_ULTIMATE_MONTHLY=${VITE_STRIPE_PRICE_ULTIMATE_MONTHLY}
ENV VITE_STRIPE_PRICE_ULTIMATE_ANNUAL=${VITE_STRIPE_PRICE_ULTIMATE_ANNUAL}
ENV VITE_POSTHOG_KEY=${VITE_POSTHOG_KEY}
ENV VITE_SENTRY_DSN=${VITE_SENTRY_DSN}
ENV SENTRY_AUTH_TOKEN=${SENTRY_AUTH_TOKEN}
ENV SENTRY_ORG=${SENTRY_ORG}
ENV SKIP_MOBILE_VIEWPORT_CHECK=1

# Build (vite build + tsc)
WORKDIR /app/myscrollr.com
RUN --mount=type=secret,id=MOTION_PLUS_TOKEN,required=true \
    MOTION_PLUS_TOKEN="$(cat /run/secrets/MOTION_PLUS_TOKEN)" npm run build

# ── Stage 2: Serve ──────────────────────────────────────────────
FROM nginx:alpine

# Copy built assets to nginx
COPY --from=builder /app/myscrollr.com/dist/client /usr/share/nginx/html
COPY --from=bar /app/desktop/dist-embed /usr/share/nginx/html/bar

# SPA fallback: route dynamic paths to _shell.html for client-side routing.
# Includes security headers, gzip compression, and proper caching.
# NOTE: script-src retains 'unsafe-inline' because TanStack Start emits inline
# SSR hydration bootstrap scripts and __root.tsx inlines the pre-paint theme
# script into static HTML served by nginx (which cannot mint per-request nonces).
# Private SPA routes (/account, /admin/*, /callback, /invite) use private-headers.conf
# which locks frame-ancestors to 'none'.
RUN printf 'server {\n\
    listen 3000;\n\
    server_name www.myscrollr.com;\n\
    include /etc/nginx/security-headers.conf;\n\
    return 301 https://myscrollr.com$request_uri;\n\
}\n\
\n\
server {\n\
    listen 3000 default_server;\n\
    server_name myscrollr.com _;\n\
    root /usr/share/nginx/html;\n\
    index index.html;\n\
\n\
    # ── Redirect-leak guards ────────────────────────────────────\n\
    # Without these, nginx builds Location headers using its own\n\
    # listen port (3000) and the inbound scheme (http, since TLS\n\
    # is terminated at the k8s ingress). That produced redirects\n\
    # like "http://myscrollr.com:3000/uplink/" — port-leaked,\n\
    # scheme-downgraded, and unreachable from the public edge.\n\
    # absolute_redirect off  -> emit relative Location ("/uplink/")\n\
    #                          which clients resolve against the\n\
    #                          original request URL (preserving\n\
    #                          https + correct host).\n\
    # port_in_redirect off   -> belt + suspenders: never include\n\
    #                          ":3000" in any Location header.\n\
    absolute_redirect off;\n\
    port_in_redirect off;\n\
\n\
    # ── Security headers (server-level) ─────────────────────────\n\
    # NOTE: nginx add_header in a child location block overrides\n\
    # ALL parent add_header directives. To work around this, we\n\
    # use an include file for shared security headers.\n\
\n\
    # ── Gzip compression ────────────────────────────────────────\n\
    gzip on;\n\
    gzip_vary on;\n\
    gzip_proxied any;\n\
    gzip_comp_level 6;\n\
    gzip_min_length 256;\n\
    gzip_types\n\
        text/plain\n\
        text/css\n\
        text/javascript\n\
        application/javascript\n\
        application/json\n\
        application/xml\n\
        image/svg+xml\n\
        font/woff2;\n\
\n\
    # ── Sentry tunnel: same-origin proxy avoids browser blocking ─\n\
    location = /api/sentry-envelope {\n\
        if ($request_method != POST) { return 405; }\n\
        resolver 1.1.1.1 8.8.8.8 valid=300s ipv6=off;\n\
        proxy_pass https://o4511384091033600.ingest.us.sentry.io/api/4511384375132160/envelope/;\n\
        proxy_ssl_server_name on;\n\
        proxy_ssl_name o4511384091033600.ingest.us.sentry.io;\n\
        proxy_ssl_verify on;\n\
        proxy_ssl_trusted_certificate /etc/ssl/cert.pem;\n\
        proxy_pass_request_headers off;\n\
        proxy_set_header Host o4511384091033600.ingest.us.sentry.io;\n\
        proxy_set_header Content-Type $content_type;\n\
        proxy_set_header Content-Length $content_length;\n\
        proxy_hide_header Set-Cookie;\n\
        proxy_hide_header Cache-Control;\n\
        proxy_connect_timeout 5s;\n\
        proxy_read_timeout 10s;\n\
        client_max_body_size 256k;\n\
        access_log off;\n\
        include /etc/nginx/security-headers.conf;\n\
        add_header Cache-Control "no-store" always;\n\
    }\n\
\n\
    # Fixed event-only PostHog proxy. Browser credentials and IP headers\n\
    # never reach the provider. Consent is enforced before SDK capture.\n\
    location = /ingest/e/ {\n\
        if ($request_method != POST) { return 405; }\n\
        resolver 1.1.1.1 8.8.8.8 valid=300s ipv6=off;\n\
        set $posthog_ingest us.i.posthog.com;\n\
        proxy_pass https://$posthog_ingest/e/$is_args$args;\n\
        proxy_ssl_server_name on;\n\
        proxy_ssl_name us.i.posthog.com;\n\
        proxy_ssl_verify on;\n\
        proxy_ssl_trusted_certificate /etc/ssl/cert.pem;\n\
        proxy_pass_request_headers off;\n\
        proxy_set_header Host us.i.posthog.com;\n\
        proxy_set_header Content-Type $content_type;\n\
        proxy_set_header Content-Encoding $http_content_encoding;\n\
        proxy_set_header Content-Length $content_length;\n\
        proxy_hide_header Set-Cookie;\n\
        proxy_hide_header Cache-Control;\n\
        proxy_connect_timeout 5s;\n\
        proxy_read_timeout 10s;\n\
        client_max_body_size 256k;\n\
        access_log off;\n\
        include /etc/nginx/security-headers.conf;\n\
        add_header Cache-Control "no-store" always;\n\
    }\n\
\n\
    # ── HTML: no-cache so users always get latest deploy ────────\n\
    # try_files order matters:\n\
    #   1. $uri              — exact file (e.g. /robots.txt, /sitemap.xml)\n\
    #   2. $uri/index.html   — prerendered route (e.g. /uplink ->\n\
    #                          /uplink/index.html). Serves the file\n\
    #                          DIRECTLY at 200. This avoids the built-in\n\
    #                          "$uri/" directory match, which would have\n\
    #                          issued a 301 to add a trailing slash —\n\
    #                          the source of the original redirect leak\n\
    #                          and a mismatch with our canonical URLs\n\
    #                          (sitemap + <link rel=canonical> declare\n\
    #                          /uplink, not /uplink/).\n\
    # Canonical marketing pages are slashless. Keep this list narrow so\n\
    # assets, auth callbacks, API paths, and the SPA fallback are untouched.\n\
    location ~ ^/(download(?:/(?:mac|windows|linux))?|uplink(?:/lifetime)?|widgets|sports|markets|news|releases|architecture|business|support|legal|status)/$ {\n\
        include /etc/nginx/security-headers.conf;\n\
        return 301 /$1$is_args$args;\n\
    }\n\
\n\
    # Retired marketing routes and direct index-file duplicates.\n\
    location = /index.html {\n\
        include /etc/nginx/security-headers.conf;\n\
        return 301 /$is_args$args;\n\
    }\n\
    location = /channels/index.html {\n\
        include /etc/nginx/security-headers.conf;\n\
        return 301 /widgets$is_args$args;\n\
    }\n\
    location ~ ^/channels/?$ {\n\
        include /etc/nginx/security-headers.conf;\n\
        return 301 /widgets$is_args$args;\n\
    }\n\
    # /fantasy retired with the Fantasy/Yahoo feature removal\n\
    # (SCROLLR-241) — send it where /channels already goes.\n\
    location = /fantasy/index.html {\n\
        include /etc/nginx/security-headers.conf;\n\
        return 301 /channels$is_args$args;\n\
    }\n\
    location ~ ^/fantasy/?$ {\n\
        include /etc/nginx/security-headers.conf;\n\
        return 301 /channels$is_args$args;\n\
    }\n\
    location ~ ^/(download(?:/(?:mac|windows|linux))?|uplink(?:/lifetime)?|widgets|sports|markets|news|releases|architecture|business|support|legal|status)/index\.html$ {\n\
        include /etc/nginx/security-headers.conf;\n\
        return 301 /$1$is_args$args;\n\
    }\n\
\n\
    # Only known client-rendered routes receive the SPA shell.\n\
    # Uses private-headers.conf (frame-ancestors none) so /admin/*, /account,\n\
    # /callback, and /invite cannot be framed cross-origin.\n\
    location ~ ^/(?:account|callback|invite)/?$|^/admin(?:/.*)?$|^/u/[^/]+/?$ {\n\
        include /etc/nginx/private-headers.conf;\n\
        add_header X-Robots-Tag "noindex, nofollow" always;\n\
        add_header Cache-Control "no-cache";\n\
        try_files /_shell.html =404;\n\
    }\n\
\n\
    location / {\n\
        include /etc/nginx/security-headers.conf;\n\
        add_header Cache-Control "no-cache";\n\
        try_files $uri $uri/index.html =404;\n\
    }\n\
\n\
    # ── The live bar (SCROLLR-310): its own CSP, framed by the site only ─\n\
    location /bar/ {\n\
        include /etc/nginx/bar-headers.conf;\n\
        add_header Cache-Control "no-cache";\n\
        try_files $uri /bar/embed.html;\n\
    }\n\
    location /bar/assets/ {\n\
        include /etc/nginx/bar-headers.conf;\n\
        expires 1y;\n\
        add_header Cache-Control "public, max-age=31536000, immutable";\n\
    }\n\
\n\
    # ── Hashed static assets: cache forever ─────────────────────\n\
    location /assets/ {\n\
        include /etc/nginx/security-headers.conf;\n\
        expires 1y;\n\
        add_header Cache-Control "public, max-age=31536000, immutable";\n\
    }\n\
\n\
    # ── Fonts: long cache ───────────────────────────────────────\n\
    location ~* \\.woff2?$ {\n\
        include /etc/nginx/security-headers.conf;\n\
        expires 1y;\n\
        add_header Cache-Control "public, max-age=31536000, immutable";\n\
        add_header Access-Control-Allow-Origin "*";\n\
    }\n\
}\n' > /etc/nginx/conf.d/default.conf && \
printf 'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;\n\
add_header X-Content-Type-Options "nosniff" always;\n\
add_header Referrer-Policy "strict-origin-when-cross-origin" always;\n\
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;\n\
add_header Content-Security-Policy "default-src '"'"'self'"'"'; frame-ancestors '"'"'self'"'"' https://relentnet.com; script-src '"'"'self'"'"' '"'"'unsafe-inline'"'"' https://js.stripe.com; style-src '"'"'self'"'"' '"'"'unsafe-inline'"'"'; img-src '"'"'self'"'"' data: https:; font-src '"'"'self'"'"'; connect-src '"'"'self'"'"' https://api.myscrollr.com https://auth.myscrollr.com https://api.stripe.com https://api.github.com; frame-src '"'"'self'"'"' https://js.stripe.com https://hooks.stripe.com; base-uri '"'"'self'"'"'; form-action '"'"'self'"'"';" always;\n\
' > /etc/nginx/security-headers.conf && \
printf 'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;\n\
add_header X-Content-Type-Options "nosniff" always;\n\
add_header Referrer-Policy "strict-origin-when-cross-origin" always;\n\
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;\n\
add_header Content-Security-Policy "default-src '"'"'self'"'"'; frame-ancestors '"'"'none'"'"'; script-src '"'"'self'"'"' '"'"'unsafe-inline'"'"' https://js.stripe.com; style-src '"'"'self'"'"' '"'"'unsafe-inline'"'"'; img-src '"'"'self'"'"' data: https:; font-src '"'"'self'"'"'; connect-src '"'"'self'"'"' https://api.myscrollr.com https://auth.myscrollr.com https://api.stripe.com https://api.github.com; frame-src '"'"'self'"'"' https://js.stripe.com https://hooks.stripe.com; base-uri '"'"'self'"'"'; form-action '"'"'self'"'"';" always;\n\
' > /etc/nginx/private-headers.conf && \
printf 'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;\n\
add_header X-Content-Type-Options "nosniff" always;\n\
add_header Referrer-Policy "strict-origin-when-cross-origin" always;\n\
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;\n\
add_header X-Robots-Tag "noindex" always;\n\
add_header Content-Security-Policy "default-src '"'"'self'"'"'; frame-ancestors '"'"'self'"'"'; script-src '"'"'self'"'"' '"'"'unsafe-inline'"'"'; style-src '"'"'self'"'"' '"'"'unsafe-inline'"'"'; img-src '"'"'self'"'"' data: https:; font-src '"'"'self'"'"'; connect-src '"'"'self'"'"' https://api.myscrollr.com; base-uri '"'"'self'"'"'; form-action '"'"'none'"'"';" always;\n\
' > /etc/nginx/bar-headers.conf

EXPOSE 3000

CMD ["nginx", "-g", "daemon off;"]
