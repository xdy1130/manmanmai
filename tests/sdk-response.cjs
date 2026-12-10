// Run: node --test tests/sdk-response.cjs (Node 22+). All HTTP responses are simulated.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.dirname(__dirname);
const site = process.env.LOGIN_SITE || (fs.existsSync(path.join(root, 'site')) ? path.join(root, 'site') : root);
const script = fs.readFileSync(path.join(site, 'vendor/supabase-2.120.0.js'), 'utf8');
const sdk = vm.runInNewContext(script + '\nsupabase', {
  URL, Headers, Request, Response, TextEncoder, TextDecoder, AbortController, atob, btoa,
  crypto: require('node:crypto').webcrypto, setTimeout, clearTimeout, setInterval, clearInterval,
  fetch() { throw new Error('Unexpected network request'); },
  WebSocket: class { constructor() { throw new Error('Unexpected socket'); } },
});

for (const [label, type, body] of [
  ['HTML', 'text/html', '<html>Invalid SSL certificate</html>'],
  ['JSON', 'application/json', '{"message":"Invalid SSL certificate"}'],
  ['empty', 'text/plain', ''],
]) {
  test('Bundled Auth SDK preserves HTTP 526 for ' + label, async () => {
    const requests = [];
    const client = sdk.createClient('https://fixture.invalid', 'fixture', {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: async (url, init) => {
        requests.push([new URL(url).pathname, init.method]);
        return new Response(body, {status: 526, headers: {'Content-Type': type}});
      } },
    });
    const {data, error} = await client.auth.signInWithPassword({
      email: 'a@example.invalid', password: 'synthetic-only',
    });
    assert.deepEqual(requests, [['/auth/v1/token', 'POST']]);
    assert.equal(data.session, null);
    assert.equal(error.name, 'AuthRetryableFetchError');
    assert.equal(error.status, 526);
  });
}

test('Page retries a persistent HTML 526 exactly once through the bundled SDK', async () => {
  const html = fs.readFileSync(path.join(site, 'index.html'), 'utf8');
  const start = html.indexOf('    function isAuthGatewayError(');
  const end = html.indexOf('    function enterVerifiedAccount(', start);
  assert.ok(start >= 0 && end > start, 'Expected login retry functions in the page');
  const delays = [];
  const signIn = vm.runInNewContext(html.slice(start, end) + '\nsignIn', {
    setAuthMessage() {}, setTimeout(resume, ms) { delays.push(ms); queueMicrotask(resume); },
  });
  let calls = 0;
  const client = sdk.createClient('https://fixture.invalid', 'fixture', {
    auth: {persistSession: false, autoRefreshToken: false, detectSessionInUrl: false},
    global: {fetch: async () => {
      calls++;
      return new Response('<html>Invalid SSL certificate</html>', {status: 526});
    }},
  });
  const {error} = await signIn(client, {email: 'a@example.invalid', password: 'synthetic-only'});
  assert.equal(calls, 2);
  assert.equal(error.status, 526);
  assert.equal(delays.length, 1);
  assert.ok(delays[0] > 0);
});
