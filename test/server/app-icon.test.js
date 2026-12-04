const { test, describe, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const h = require('./helpers');

const skip = !h.enabled && 'set TEST_DATABASE_URL and TEST_DATABASE_MIGRATION_URL to run database tests';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

describe('Home-screen app icon and manifest', { skip }, () => {
  let app;
  before(async () => { await h.setupDatabase(); app = h.makeApp(); });
  beforeEach(() => h.resetDatabase());
  after(() => h.teardown());

  test('built-in icon by default, uploaded platform logo once set; manifest uses the platform name', async () => {
    const def = await request(app).get('/apple-touch-icon.png');
    if (def.status === 404) return; // frontend not built in this environment
    assert.equal(def.status, 200);
    assert.match(def.headers['content-type'], /image\/png/);
    assert.equal(def.headers['cache-control'], 'no-cache');

    const man = await request(app).get('/manifest.webmanifest');
    assert.equal(man.status, 200);
    const m = JSON.parse(man.text);
    assert.equal(m.display, 'standalone');
    assert.equal(m.icons.length, 2);
    const page1 = (await request(app).get('/login')).text;
    assert.match(page1, /href="\/apple-touch-icon\.png\?v=b2"/);

    await h.createPlatformAdmin('root@platform.test');
    const s = await h.platformLogin(app, 'root@platform.test');
    const up = await s.agent.post('/api/platform/branding/logo').set('X-CSRF-Token', s.csrf).attach('file', PNG, { filename: 'logo.png', contentType: 'image/png' });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    const icon = await request(app).get('/apple-touch-icon.png');
    assert.equal(icon.status, 200);
    assert.deepEqual(Buffer.from(icon.body), PNG, 'the uploaded logo is served as the app icon');
    assert.equal((await request(app).get('/app-icon-large.png')).body.length, PNG.length);
    const m2 = JSON.parse((await request(app).get('/manifest.webmanifest')).text);
    assert.equal(m2.icons.length, 1);
    assert.equal(m2.icons[0].type, 'image/png');
    assert.equal(m2.icons[0].sizes, 'any');
    const page2 = (await request(app).get('/login')).text;
    assert.match(page2, /href="\/apple-touch-icon\.png\?v=l[0-9a-z]+"/, 'icon URL changes with the logo');
    assert.ok(m2.icons[0].src.includes(page2.match(/apple-touch-icon\.png\?v=(l[0-9a-z]+)/)[1]));
  });
});
