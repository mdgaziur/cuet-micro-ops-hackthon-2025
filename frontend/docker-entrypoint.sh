#!/bin/sh

# Generate config.js from environment variables
cat <<EOF > /usr/share/nginx/html/config.js
window.env = {
  SENTRY_DSN: "${VITE_SENTRY_DSN}",
  OTEL_EXPORTER_OTLP_ENDPOINT: "${VITE_OTEL_EXPORTER_OTLP_ENDPOINT}"
};
EOF

# Start Nginx
exec nginx -g "daemon off;"
