// Run against a freshly started Rust server using an empty temporary directory.
import assert from 'node:assert/strict';
const arg = process.argv[2];
const base = 'http://127.0.0.1:' + Number(arg);
const request = (path, options={})=>fetch(base+path,{signal:AbortSignal.timeout(5000),...options});
assert.match(await (await request('/')).text(),/<title>轻邮 Mailite/);
for(const path of ['/app.js','/styles.css','/api/health']) assert.equal((await request(path)).status,200);
assert.equal((await request('/_native/clear',{method:'POST'})).status,405);
assert.equal((await request('/api/cache')).status,403);
const {csrfToken} = await (await request('/api/session')).json();
const headers = {'x-csrf-token':csrfToken,'content-type':'application/json'};
const get = async path => {
  const response = await request(path,{headers});
  assert.equal(response.status,200,path);
  return response.json();
};
const {accounts,localCache} = await get('/api/accounts');
assert.equal(localCache,true);
assert.equal((await request('/api/notifications',{method:'POST',headers,body:'{}'})).status,400);
assert.equal((await request('/api/preferences',{method:'PUT',headers:{...headers,origin:'https://example.com'},body:'{}'})).status,403);

assert.deepEqual(accounts,[]);
if (process.env.MAILITE_NATIVE_UI) {
  const { launchUiBrowser } = await import('./ui-browser.mjs');
  const browser = await launchUiBrowser();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await page.locator('#onboarding').waitFor({ timeout: 6000 });
    await page.locator('[data-provider="126"][data-action="open-add-account"]').first().click({ timeout: 5000 });
    await page.locator('#modal-root input[type=email]').waitFor({ timeout: 5000 });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}
assert.deepEqual(await get('/api/cache'),{bytes:0});
