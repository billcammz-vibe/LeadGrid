// Structured request logger: one JSON line per request on stdout (Vercel collects it as-is).
//
// It is an ALLOW-LIST. Only the fields below can ever be written; anything else passed in is
// dropped, so a careless `log({ body })` cannot put lead data or secrets in the logs. There is no
// free-text field at all: an error is described by its class, status, code and the file:line it was
// thrown from (errorAt) — enough to find the bug, nothing that can carry a lead's name.

const FIELDS = ['requestId', 'route', 'method', 'userId', 'status', 'durationMs', 'outcome', 'errorName', 'errorStatus', 'errorCode', 'errorAt', 'version'];

function build(entry) {
  const line = { ts: new Date().toISOString(), level: entry.level || 'info', msg: 'request' };
  for (const k of FIELDS) if (entry[k] !== undefined && entry[k] !== null) line[k] = entry[k];
  return line;
}

// "server/hunter.js:212" from an error's stack: the first frame inside our own code.
function locate(err) {
  const m = err && typeof err.stack === 'string' && err.stack.match(/((?:server|api|src)\/[\w./-]+\.m?js):(\d+)/);
  return m ? `${m[1]}:${m[2]}` : undefined;
}

function log(entry) {
  const line = build(entry);
  const out = JSON.stringify(line);
  (line.level === 'error' ? console.error : console.log)(out);
  return line;
}

module.exports = { log, build, locate, FIELDS };
