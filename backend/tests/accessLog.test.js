const { it } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { startServer } = require('../server');

it('logs only method, status and duration for requests with private metadata', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'trip-access-'));
  const lines = [];
  const { server, close } = await startServer({
    host: '127.0.0.1',
    port: 0,
    jwtSecret: randomUUID(),
    dbPath: ':memory:',
    uploadsDir: root,
    corsOrigins: [],
    logging: true,
    logStream: { write: (line) => lines.push(line) },
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await close();
    await rm(root, { recursive: true, force: true });
  });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/private-id?location=sample`, {
    headers: { authorization: 'Bearer synthetic', referer: 'https://example.invalid/private', 'user-agent': 'test-device' },
  });
  await response.text();
  assert.equal(response.status, 404);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^GET 404 \d+(?:\.\d+)? ms\n$/);
});
