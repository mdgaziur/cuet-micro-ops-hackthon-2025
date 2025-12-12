export const config = {
  sentryDsn: (window as any).env?.SENTRY_DSN || import.meta.env.VITE_SENTRY_DSN,
  otelEndpoint:
    (window as any).env?.OTEL_EXPORTER_OTLP_ENDPOINT ||
    import.meta.env.VITE_OTEL_EXPORTER_OTLP_ENDPOINT ||
    "http://localhost:4318/v1/traces",
};
