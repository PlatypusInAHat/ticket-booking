const parsePositiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

// AWS ALB default idle timeout is 60s. Node.js http.Server defaults to 5s keepAliveTimeout,
// which causes ALB to reuse a closing socket and return HTTP 502 Bad Gateway under load.
// Keeping Node.js keepAliveTimeout (65s) > ALB idle timeout (60s) and headersTimeout (66s) >
// keepAliveTimeout eliminates that race condition.
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65000;
const DEFAULT_HEADERS_TIMEOUT_MS = 66000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 25000;

const configureHttpServer = (server, { serviceName = 'service' } = {}) => {
  if (!server) {
    return server;
  }

  const keepAliveTimeout = parsePositiveInt(
    process.env.HTTP_KEEP_ALIVE_TIMEOUT_MS,
    DEFAULT_KEEP_ALIVE_TIMEOUT_MS
  );
  const headersTimeout = Math.max(
    parsePositiveInt(process.env.HTTP_HEADERS_TIMEOUT_MS, DEFAULT_HEADERS_TIMEOUT_MS),
    keepAliveTimeout + 1000
  );
  const requestTimeout = parsePositiveInt(
    process.env.HTTP_REQUEST_TIMEOUT_MS,
    DEFAULT_REQUEST_TIMEOUT_MS
  );

  server.keepAliveTimeout = keepAliveTimeout;
  server.headersTimeout = headersTimeout;
  server.requestTimeout = requestTimeout;

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[${serviceName}] received ${signal}, draining HTTP connections...`);

    const forceExitTimer = setTimeout(() => {
      console.error(`[${serviceName}] forced exit after shutdown timeout`);
      process.exit(1);
    }, parsePositiveInt(process.env.HTTP_SHUTDOWN_TIMEOUT_MS, DEFAULT_SHUTDOWN_TIMEOUT_MS));

    if (typeof forceExitTimer.unref === 'function') {
      forceExitTimer.unref();
    }

    server.close((error) => {
      clearTimeout(forceExitTimer);
      if (error) {
        console.error(`[${serviceName}] error closing HTTP server:`, error.message);
        process.exit(1);
      }
      process.exit(0);
    });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  return server;
};

module.exports = configureHttpServer;
