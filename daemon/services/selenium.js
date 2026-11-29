'use strict';

const {mkdir, writeFile} = require('node:fs/promises');
const {dirname} = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {error, Key} = require('selenium-webdriver');
const chrome = require('selenium-webdriver/chrome');
const {BrowsingContext} = require('selenium-webdriver/bidi/generated/browsing_context');
const {Input} = require('selenium-webdriver/bidi/generated/input');
const {Network} = require('selenium-webdriver/bidi/generated/network');
const {Script} = require('selenium-webdriver/bidi/generated/script');
const {Executor, Response} = require('selenium-webdriver/http');

class SeleniumError extends Error {
  constructor(message, {code = 'SELENIUM_ERROR', cause} = {}) {
    super(message, {cause});
    this.name = 'SeleniumError';
    this.code = code;
  }
}

function httpUrl(value, base) {
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('Expected an HTTP(S) URL without credentials');
  }
  return url;
}

function normalizeTrustedOrigins(origins) {
  if (!Array.isArray(origins) || !origins.length) {
    throw new TypeError('Configure at least one trusted application origin');
  }
  return new Set(origins.map(value => {
    const url = httpUrl(value);
    if (url.pathname !== '/' || url.search || url.hash) {
      throw new TypeError('Trusted entries must be origins without paths, queries or fragments');
    }
    return url.origin;
  }));
}

function resolveTrustedUrl(value, origins, base) {
  try {
    const url = httpUrl(value, base);
    if (origins.has(url.origin)) return url.href;
  } catch {
    // Invalid and non-HTTP URLs are denied by the same policy.
  }
  throw new SeleniumError('Navigation is outside the trusted application origins', {
    code: 'NAVIGATION_BLOCKED',
  });
}

function positiveTimeout(value, name) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError(`${name} must be a positive timeout in milliseconds`);
  }
  return value;
}

function commandExecutor(server, timeoutMs) {
  const base = server.href.replace(/\/$/, '');
  return new Executor({
    async send(request) {
      const headers = Object.fromEntries(request.headers);
      const body = ['POST', 'PUT'].includes(request.method)
        ? JSON.stringify(request.data) : undefined;
      if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8';
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        const response = await fetch(base + request.path, {
          method: request.method, headers, body, signal, redirect: 'error',
        });
        return new Response(response.status, Object.fromEntries(response.headers), await response.text());
      } catch (cause) {
        if (signal.aborted) {
          throw new SeleniumError(`Selenium command timed out after ${timeoutMs} ms`, {
            code: 'SELENIUM_TIMEOUT', cause,
          });
        }
        throw new SeleniumError('Could not complete a request to the remote Selenium server', {
          code: 'SELENIUM_TRANSPORT', cause,
        });
      }
    },
  });
}

async function browserOperation(label, action) {
  try {
    return await action();
  } catch (cause) {
    if (cause instanceof SeleniumError) throw cause;
    const firstLine = cause.message?.split('\n')[0] ?? String(cause);
    throw new SeleniumError(`${label}: ${firstLine}`, {
      code: cause instanceof error.TimeoutError ? 'SELENIUM_TIMEOUT' : 'SELENIUM_ERROR',
      cause,
    });
  }
}

async function withDeadline(promise, timeoutMs, operation) {
  const cancel = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(timeoutMs, null, {signal: cancel.signal}).then(() => {
        throw new SeleniumError(`${operation} timed out after ${timeoutMs} ms`, {
          code: 'SELENIUM_TIMEOUT',
        });
      }),
    ]);
  } finally {
    cancel.abort();
  }
}

async function guardedNavigation(driver, origins) {
  let blocked;
  let interceptionError;
  const [network, browsing, input, script] = await Promise.all([
    Network.create(driver), BrowsingContext.create(driver), Input.create(driver), Script.create(driver),
  ]);
  // Consume the standard wire fields; Chrome also adds its own event fields.
  await network.addCallback({method: Network.BEFORE_REQUEST_SENT.method}, event => {
    if (!event.isBlocked) return;
    let allowed = false;
    try {
      resolveTrustedUrl(event.request.url, origins);
      allowed = true;
    } catch (cause) {
      if (event.navigation) blocked ??= cause;
    }
    const parameters = {request: event.request.request};
    const command = allowed ? network.continueRequest(parameters) : network.failRequest(parameters);
    command.catch(cause => {
      interceptionError ??= new SeleniumError('Selenium network interception failed', {cause});
    });
  });
  await network.addIntercept({phases: ['beforeRequestSent']});
  const {contexts: [tab]} = await browsing.getTree({maxDepth: 0});
  const context = tab.context;

  async function find(selector) {
    try {
      const {nodes: [node]} = await browsing.locateNodes({
        context, maxNodeCount: 1, locator: {type: 'css', value: selector},
      });
      return node?.sharedId ? {sharedId: node.sharedId} : null;
    } catch (cause) {
      if (isDocumentTransition(cause)) return null;
      throw cause;
    }
  }

  // Fixed DOM helpers receive element references and other data as protocol arguments.
  // Test definitions never supply a function declaration.
  async function inspect(element, functionDeclaration, args = []) {
    const reply = await script.callFunction({
      functionDeclaration, arguments: [element, ...args],
      target: {context}, awaitPromise: false,
    });
    if (reply.type !== 'success') throw new SeleniumError('Could not interact with the page element');
    return reply.result.value ?? null;
  }

  return {
    check() {
      if (interceptionError) throw interceptionError;
      if (blocked) throw blocked;
    },
    navigate(url) {
      return browsing.navigate({context, url, wait: 'complete'});
    },
    find,
    async click(element) {
      await inspect(element, "element => element.scrollIntoView({block:'center', inline:'center'})");
      await input.performActions({
        context,
        actions: [{type: 'pointer', id: 'mouse', parameters: {pointerType: 'mouse'}, actions: [
          {type: 'pointerMove', x: 0, y: 0,
            origin: {type: 'element', element}},
          {type: 'pointerDown', button: 0},
          {type: 'pointerUp', button: 0},
        ]}],
      });
    },
    async type(element, text) {
      await inspect(element, "element => { element.focus(); if (element.ownerDocument.activeElement !== element || element.readOnly || element.disabled) throw new Error('Element is not editable'); }");
      const keys = value => [{type: 'keyDown', value}, {type: 'keyUp', value}];
      await input.performActions({
        context,
        actions: [{type: 'key', id: 'keyboard', actions: [
          {type: 'keyDown', value: Key.CONTROL}, ...keys('a'), {type: 'keyUp', value: Key.CONTROL},
          ...keys(Key.BACK_SPACE), ...Array.from(text).flatMap(keys),
        ]}],
      });
    },
    getText: element => inspect(element, "element => (element.innerText ?? '').trim()"),
    getAttribute: (element, name) => inspect(element,
      "(element, name) => name === 'value' && 'value' in element ? String(element.value) : element.getAttribute(name)",
      [{type: 'string', value: name}]),
    isVisible: element => inspect(element,
      "element => element.checkVisibility({visibilityProperty:true,opacityProperty:true})"),
    async screenshot() {
      return (await browsing.captureScreenshot({context})).data;
    },
  };
}

function isDocumentTransition(error) {
  return /Cannot find context with specified id|Node with given id does not belong to the document|no such node|stale element reference/i
    .test(error.message);
}

function browserSession(driver, {origins, navigation, waitTimeoutMs, pageLoadTimeoutMs, commandTimeoutMs}) {
  async function run(label, action, timeoutMs = commandTimeoutMs) {
    navigation.check();
    try {
      return await browserOperation(label, () => withDeadline(action(), timeoutMs, label));
    } finally {
      navigation.check();
    }
  }

  function locate(selector) {
    return driver.wait(() => navigation.find(selector), waitTimeoutMs, `Finding ${selector}`, 100);
  }

  return {
    navigate(url) {
      const destination = resolveTrustedUrl(url, origins);
      return run('Navigate', async () => {
        const result = await withDeadline(navigation.navigate(destination), pageLoadTimeoutMs, 'Navigation');
        resolveTrustedUrl(result.url, origins);
      });
    },
    findElement(selector) {
      return run('Find element', () => locate(selector));
    },
    exists(selector) {
      return run('Check element existence', async () => Boolean(await navigation.find(selector)));
    },
    click(selector) {
      return run('Click element', async () => {
        await navigation.click(await locate(selector));
      });
    },
    type(selector, value) {
      return run('Enter text', async () => {
        await navigation.type(await locate(selector), String(value));
      });
    },
    getText(selector) {
      return run('Read element text', async () => navigation.getText(await locate(selector)));
    },
    getAttribute(selector, name) {
      return run('Read element attribute', async () => navigation.getAttribute(await locate(selector), name));
    },
    waitFor(selector, {text, timeoutMs = waitTimeoutMs} = {}) {
      positiveTimeout(timeoutMs, 'Wait timeout');
      return run('Wait for element', () => driver.wait(async () => {
        try {
          const element = await navigation.find(selector);
          return element && await navigation.isVisible(element)
            && (text === undefined || await navigation.getText(element) === text);
        } catch (cause) {
          if (isDocumentTransition(cause)) return false;
          throw cause;
        }
      }, timeoutMs, `Waiting for ${selector}`, 100), Math.min(timeoutMs + commandTimeoutMs, 2_147_483_647));
    },
    screenshot(path) {
      return browserOperation('Save failure screenshot', async () => {
        const png = await withDeadline(navigation.screenshot(), commandTimeoutMs, 'Screenshot');
        await mkdir(dirname(path), {recursive: true});
        await writeFile(path, png, {encoding: 'base64', flag: 'wx'});
        return path;
      });
    },
  };
}

function createSeleniumConnector({
  serverUrl = process.env.SELENIUM_URL ?? 'http://127.0.0.1:4444',
  commandTimeoutMs = Number(process.env.SELENIUM_COMMAND_TIMEOUT_MS ?? 20_000),
  waitTimeoutMs = Number(process.env.SELENIUM_WAIT_TIMEOUT_MS ?? 5000),
  pageLoadTimeoutMs = Number(process.env.SELENIUM_PAGE_LOAD_TIMEOUT_MS ?? 10_000),
} = {}) {
  const server = httpUrl(serverUrl);
  if (server.search || server.hash) throw new TypeError('Selenium URL cannot have a query or fragment');
  positiveTimeout(commandTimeoutMs, 'Selenium command timeout');
  positiveTimeout(waitTimeoutMs, 'Selenium wait timeout');
  positiveTimeout(pageLoadTimeoutMs, 'Selenium page-load timeout');

  async function checkConnection() {
    return browserOperation('Check remote Selenium readiness', async () => {
      const url = `${server.href.replace(/\/$/, '')}/status`;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(commandTimeoutMs), redirect: 'error',
      });
      if (!response.ok || (await response.json()).value?.ready !== true) {
        throw new SeleniumError('Remote Selenium is not ready', {code: 'SELENIUM_UNAVAILABLE'});
      }
      return {connected: true};
    });
  }

  async function withSession({trustedOrigins}, callback) {
    const origins = normalizeTrustedOrigins(trustedOrigins);
    const options = new chrome.Options().addArguments('--headless=new').enableBidi()
      .set('timeouts', {implicit: 0, pageLoad: pageLoadTimeoutMs, script: commandTimeoutMs});
    const driver = chrome.Driver.createSession(options, commandExecutor(server, commandTimeoutMs));
    let hasSession = false;
    let failure;
    try {
      await browserOperation('Create remote Chrome session', () => driver.getSession());
      hasSession = true;
      const navigation = await browserOperation('Configure browser origin guard',
        () => withDeadline(guardedNavigation(driver, origins), commandTimeoutMs, 'Origin guard setup'));
      return await callback(browserSession(driver, {
        origins, navigation, waitTimeoutMs, pageLoadTimeoutMs, commandTimeoutMs,
      }));
    } catch (cause) {
      failure = cause;
      throw cause;
    } finally {
      if (hasSession) {
        try {
          await browserOperation('Close remote Chrome session', () => driver.quit());
        } catch (cause) {
          throw new SeleniumError('Remote Chrome session cleanup failed', {
            code: 'SELENIUM_CLEANUP',
            cause: failure ? new AggregateError([failure, cause]) : cause,
          });
        }
      }
    }
  }

  return {checkConnection, withSession};
}

module.exports = {createSeleniumConnector, normalizeTrustedOrigins, resolveTrustedUrl, SeleniumError};
