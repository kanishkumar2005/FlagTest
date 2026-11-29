'use strict';

const assert = require('node:assert/strict');
const {mkdtemp, readFile, rm} = require('node:fs/promises');
const {createServer} = require('node:http');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');
const {createSeleniumConnector} = require('../services/selenium');

const appUrl = new URL(process.env.SAMPLE_APP_BROWSER_URL ?? 'http://sample-app:3000/');
const seleniumUrl = process.env.SELENIUM_URL ?? 'http://127.0.0.1:4444';
const fixtureHost = process.env.SELENIUM_FIXTURE_HOST;
const connector = createSeleniumConnector({serverUrl: seleniumUrl});

async function assertNoRemoteSession() {
  const response = await fetch(`${seleniumUrl.replace(/\/$/, '')}/status`, {
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const {value} = await response.json();
  assert.equal(value.ready, true);
  assert.ok(value.nodes.every(node => node.slots.every(slot => slot.session === null)));
}

async function startFixture(host, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  return server;
}

test('remote Chrome reads, waits, clears, types, clicks and captures a PNG', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'flagtest-selenium-'));
  const screenshot = join(directory, 'assertion.png');
  try {
    await assert.rejects(connector.withSession({trustedOrigins: [appUrl.origin]}, async browser => {
      await browser.navigate(appUrl.href);
      assert.ok(await browser.findElement('#quantity'));
      assert.equal(await browser.getAttribute('#quantity', 'value'), '1');
      assert.equal(await browser.getText('#status'), 'Ready to check out.');
      assert.equal(await browser.exists('#quantity'), true);
      assert.equal(await browser.exists('#missing'), false);
      await assert.rejects(browser.waitFor('#status', {text: 'Checkout calculated.', timeoutMs: 200}), {
        code: 'SELENIUM_TIMEOUT',
      });
      await browser.type('#quantity', 5);
      assert.equal(await browser.getAttribute('#quantity', 'value'), '5');
      await browser.click('#checkout');
      await browser.waitFor('#status', {text: 'Checkout calculated.'});
      assert.equal(await browser.getText('#subtotal'), '5000.00');
      assert.equal(await browser.screenshot(screenshot), screenshot);
      assert.equal(await browser.getText('#subtotal'), '4999.99');
    }), {code: 'ERR_ASSERTION'});
    assert.equal((await readFile(screenshot)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    await assertNoRemoteSession();
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test('cleans up after browser operation errors and blocks untrusted navigation', async () => {
  await assert.rejects(connector.withSession({trustedOrigins: [appUrl.origin]}, async browser => {
    await assert.rejects(async () => browser.navigate('http://flagsmith:8000/'), {
      code: 'NAVIGATION_BLOCKED',
    });
    await browser.navigate(appUrl.href);
    await browser.findElement('[');
  }), {code: 'SELENIUM_ERROR'});
  await assertNoRemoteSession();
});

test('rejects an off-origin redirect before the browser sends the request', {
  skip: !fixtureHost && 'Set SELENIUM_FIXTURE_HOST to the Compose network gateway',
}, async () => {
  let received = 0;
  const blocked = await startFixture(fixtureHost, (_, response) => {
    received += 1;
    response.end('outside the allowlist');
  });
  try {
    const allowed = await startFixture(fixtureHost, (request, response) => {
      if (request.url === '/same-origin') response.writeHead(302, {Location: '/fixture'});
      if (request.url === '/off-origin') {
        const location = `http://${fixtureHost}:${blocked.address().port}/blocked`;
        response.writeHead(302, {Location: location});
      }
      response.end('trusted fixture');
    });
    try {
      const origin = `http://${fixtureHost}:${allowed.address().port}`;
      await assert.rejects(connector.withSession({trustedOrigins: [origin]}, async browser => {
        await browser.navigate(`${origin}/same-origin`);
        assert.equal(await browser.getText('body'), 'trusted fixture');
        await browser.navigate(`${origin}/off-origin`);
      }), {code: 'NAVIGATION_BLOCKED'});
      assert.equal(received, 0);
      await assertNoRemoteSession();
    } finally {
      allowed.close();
    }
  } finally {
    blocked.close();
  }
});

test('classifies an unresponsive remote server as an infrastructure timeout', async () => {
  const slow = await startFixture('127.0.0.1', () => {});
  try {
    const client = createSeleniumConnector({
      serverUrl: `http://127.0.0.1:${slow.address().port}`, commandTimeoutMs: 100,
    });
    await assert.rejects(client.withSession({trustedOrigins: [appUrl.origin]}, () => {
      assert.fail('No session should be created');
    }), {code: 'SELENIUM_TIMEOUT'});
  } finally {
    slow.close();
    slow.closeAllConnections();
  }
});
