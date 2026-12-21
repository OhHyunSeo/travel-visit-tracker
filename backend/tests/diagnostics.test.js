const { it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { diagnostic } = require('../src/diagnostics');
const { errorHandler } = require('../src/http');

function failedStartup(overrides) {
  const root = join(tmpdir(), 'synthetic-private-' + randomUUID());
  const result = spawnSync(process.execPath, [require.resolve('../server')], {
    env: {
      JWT_SECRET: randomUUID(),
      DB_PATH: join(root, 'data.sqlite'),
      UPLOADS_DIR: join(root, 'uploads'),
      TLS_CERT_PATH: join(root, 'client-name.pem'),
      TLS_KEY_PATH: join(root, 'key.pem'),
      ...overrides,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  return result.stderr;
}

it('reports a missing file at startup without the TLS path or filename', () => {
  const message = failedStartup({});
  assert.match(message, /ENOENT/);
  assert.doesNotMatch(message, /synthetic-private-|client-name|\.pem/);
});

it('keeps actionable configuration errors without printing supplied values', () => {
  const message = failedStartup({ JWT_SECRET: 'synthetic-placeholder' });
  assert.match(message, /JWT_SECRET/);
  assert.doesNotMatch(message, /synthetic-placeholder/);
});

it('keeps listener addresses and unknown error codes out of diagnostics', () => {
  const error = Object.assign(new Error('listen 192.0.2.1 synthetic-token'), {
    code: 'EADDRINUSE',
  });
  assert.match(diagnostic(error), /^EADDRINUSE/);
  for (const code of ['EADDRINUSE', 'synthetic-token', 'constructor', undefined]) {
    error.code = code;
    assert.doesNotMatch(diagnostic(error), /192\.0\.2|synthetic-token|constructor/);
  }
});

it('closes an interrupted response without forwarding private details to the default logger', () => {
  for (const state of [{}, { writableEnded: true }, { destroyed: true }]) {
    const closed = [];
    const response = { headersSent: true, ...state, destroy: (...args) => closed.push(args) };
    errorHandler(new Error('private file path'), {}, response, () => assert.fail('forwarded exception'));
    assert.deepEqual(closed, state.writableEnded || state.destroyed ? [] : [[]]);
  }
});
