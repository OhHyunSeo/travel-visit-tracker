const http = require('node:http');
const https = require('node:https');
const { readFile } = require('node:fs/promises');
const { readConfig } = require('./src/config');
const { createBackend } = require('./src/app');
const { diagnostic } = require('./src/diagnostics');

async function startServer(config = readConfig()) {
  // Read and validate the TLS pair before opening or migrating any storage.
  const server = config.tls
    ? https.createServer({
        cert: await readFile(config.tls.certPath),
        key: await readFile(config.tls.keyPath),
        minVersion: 'TLSv1.2',
      })
    : http.createServer();
  const backend = await createBackend(config);
  server.on('request', backend.app);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await backend.close();
    throw error;
  }
  return { server, ...backend };
}
async function main() {
  const config = readConfig();
  const { server, close } = await startServer(config);
  const protocol = config.tls ? 'https' : 'http';
  console.log(
    `Travel Visit Tracker Backend listening on ${protocol} port ${server.address().port}`,
  );
  function stop() {
    server.close(() =>
      close().catch(() => {
        process.exitCode = 1;
      }),
    );
  }
  server.on('error', (error) => {
    console.error('Backend listener failed:', diagnostic(error));
    process.exitCode = 1;
    stop();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
}
if (require.main === module)
  main().catch((error) => {
    console.error('Failed to start server:', diagnostic(error));
    process.exitCode = 1;
  });
module.exports = { startServer };
