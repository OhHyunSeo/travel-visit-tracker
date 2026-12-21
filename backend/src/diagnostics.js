// Reserved for fixed operator instructions written in this application.
// Never wrap an exception, request field or filesystem path in this type.
class OperatorError extends Error {}

const hints = new Map([
  ['ENOENT', 'A required file or directory was not found. Check the configured paths.'],
  ['EISDIR', 'Expected a file. Check the configured paths.'],
  ['EACCES', 'Check file and port permissions.'],
  ['EPERM', 'Check the permissions of the service account.'],
  ['EADDRINUSE', 'The port is already in use.'],
  ['EADDRNOTAVAIL', 'Check the configured listening address.'],
  ['ENOTFOUND', 'The configured host could not be resolved.'],
  ['ENOSPC', 'The storage volume is full.'],
  ['SQLITE_CANTOPEN', 'Check database access.'],
  ['SQLITE_BUSY', 'The database is busy.'],
  ['ERR_OSSL_PEM_NO_START_LINE', 'Check the certificate and key format.'],
  ['ERR_OSSL_X509_KEY_VALUES_MISMATCH', 'The certificate and key do not match.'],
]);

function diagnostic(error) {
  if (error instanceof OperatorError) return error.message;
  const code = error?.code;
  if (hints.has(code)) return `${code} — ${hints.get(code)}`;
  return 'Check configuration, storage and service availability.';
}

module.exports = { OperatorError, diagnostic };
