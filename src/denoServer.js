// Deno Deploy dynamic-runtime entry point.
//
// Keep this separate from localServer.js so Vercel and ordinary Node local
// development retain their existing entry points. Deno Deploy starts a normal
// Node-compatible HTTP server and routes public/** through the shared Express
// application.
const { buildAppFromEnv } = require('./app');

function configuredPort(argv = process.argv, env = process.env) {
  const flagIndex = argv.indexOf('--port');
  const fromFlag = flagIndex >= 0 ? Number(argv[flagIndex + 1]) : NaN;
  const fromEnv = Number(env.PORT);
  if (Number.isInteger(fromFlag) && fromFlag > 0) return fromFlag;
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  return 8000;
}

function startDenoServer() {
  const port = configuredPort();
  const app = buildAppFromEnv();
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Telegram Poll Manager listening on port ${port}`);
  });

  server.on('error', (error) => {
    console.error('Fatal: Deno Deploy web server failed to start:', error.message);
    process.exitCode = 1;
  });
  return server;
}

if (require.main === module) startDenoServer();

module.exports = { configuredPort, startDenoServer };
