export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { resolveTelemetryBackend } = await import('./lib/observability/backend');

    const backend = resolveTelemetryBackend();

    if (backend === 'datadog') {
      await import('./datadog/tracer');
    } else if (backend === 'otlp') {
      await import('./otel/instrumentation');
    }

    const { initializeR2Folder } = await import('./lib/externalimage/r2-folder');
    try {
      await initializeR2Folder();
    } catch (error) {
      // The standalone server can keep listening after an instrumentation error.
      console.error('SecureBuild API startup failed:', error);
      process.exit(1);
    }
  }
}
