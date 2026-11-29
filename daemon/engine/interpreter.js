'use strict';

const {randomUUID} = require('node:crypto');
const {tmpdir} = require('node:os');
const {join, resolve} = require('node:path');
const {z} = require('zod');
const {createSeleniumConnector, normalizeTrustedOrigins, resolveTrustedUrl} = require('../services/selenium');

const nonEmpty = z.string().trim().min(1);
const scalar = z.union([z.string(), z.number(), z.boolean()]);
const envelope = z.strictObject({steps: z.array(z.record(z.string(), z.unknown())).min(1)});
const stepSchema = z.discriminatedUnion('action', [
  z.strictObject({action: z.literal('navigate'), url: nonEmpty}),
  z.strictObject({action: z.literal('click'), selector: nonEmpty}),
  z.strictObject({action: z.literal('type'), selector: nonEmpty, value: scalar}),
  z.strictObject({
    action: z.literal('waitFor'), selector: nonEmpty, text: z.string().optional(),
    timeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
  }),
  z.strictObject({action: z.literal('assertText'), selector: nonEmpty, expected: scalar}),
  z.strictObject({action: z.literal('assertExists'), selector: nonEmpty}),
  z.strictObject({
    action: z.literal('assertNumber'), selector: nonEmpty, expected: z.number(),
    tolerance: z.number().nonnegative().default(0),
  }),
]);

class TestValidationError extends Error {
  constructor(message, stepIndex = null, cause) {
    super(message, {cause});
    this.name = 'TestValidationError';
    this.code = cause?.code ?? 'INVALID_TEST';
    this.stepIndex = stepIndex;
  }
}

class AssertionFailure extends Error {
  constructor(message, expected, actual) {
    super(message);
    this.name = 'AssertionFailure';
    this.code = 'ASSERTION_FAILED';
    this.expected = expected;
    this.actual = actual;
  }
}

function lookupVariable(path, dataset, flags) {
  const names = path.split('.');
  if (names.some(name => !/^[\w-]+$/.test(name))) {
    throw new TypeError(`Invalid variable ${path}`);
  }
  let value = dataset;
  if (names[0] === 'flags') {
    names.shift();
    value = flags;
  }
  for (const name of names) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, name)) {
      throw new TypeError(`Unresolved variable ${path}`);
    }
    value = value[name];
  }
  if (value === undefined) throw new TypeError(`Unresolved variable ${path}`);
  return value;
}

function substitute(value, dataset, flags) {
  if (typeof value !== 'string' || !value.includes('${')) return value;
  const tokens = /\$\{([^{}]+)\}/g;
  if (value.replace(tokens, '').includes('${')) throw new TypeError('Malformed variable placeholder');
  const whole = value.match(/^\$\{([^{}]+)\}$/);
  if (whole) return lookupVariable(whole[1], dataset, flags);
  return value.replace(tokens, (_, path) => {
    const item = lookupVariable(path, dataset, flags);
    if (item !== null && typeof item === 'object') {
      throw new TypeError(`Variable ${path} must be a scalar when interpolated into text`);
    }
    return String(item);
  });
}

function prepareTest(definition, {targetUrl, trustedOrigins, dataset = {}, flags = {}} = {}) {
  const validated = envelope.safeParse(definition);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    throw new TestValidationError(issue.message, Number.isInteger(issue.path[1]) ? issue.path[1] : null);
  }
  let origins;
  let base;
  try {
    origins = normalizeTrustedOrigins(trustedOrigins);
    base = resolveTrustedUrl(targetUrl, origins);
  } catch (cause) {
    throw new TestValidationError(cause.message, null, cause);
  }
  const steps = validated.data.steps.map((raw, index) => {
    try {
      const fields = Object.fromEntries(Object.entries(raw).map(([key, value]) => [
        key, key === 'action' ? value : substitute(value, dataset, flags),
      ]));
      const parsed = stepSchema.safeParse(fields);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new TypeError(`${issue.path.join('.') || 'step'}: ${issue.message}`);
      }
      const step = parsed.data;
      if (step.action === 'navigate') step.url = resolveTrustedUrl(step.url, origins, base);
      return step;
    } catch (cause) {
      throw new TestValidationError(`Step ${index + 1}: ${cause.message}`, index, cause);
    }
  });
  return {steps, trustedOrigins: [...origins]};
}

function compare(expected, actual, matches, message) {
  if (!matches) throw new AssertionFailure(message, expected, actual);
  return {expected, actual};
}

async function executeStep(browser, step) {
  const {selector, expected} = step;
  switch (step.action) {
    case 'navigate':
      await browser.navigate(step.url);
      break;
    case 'click':
      await browser.click(selector);
      break;
    case 'type':
      await browser.type(selector, step.value);
      break;
    case 'waitFor':
      await browser.waitFor(selector, {text: step.text, timeoutMs: step.timeoutMs});
      break;
    case 'assertExists': {
      const actual = await browser.exists(selector);
      return compare(true, actual, actual, `Expected an element matching ${selector}`);
    }
    case 'assertText': {
      const actual = await browser.getText(selector);
      return compare(expected, actual, actual === String(expected), `Text did not match for ${selector}`);
    }
    case 'assertNumber': {
      const text = (await browser.getText(selector)).trim();
      const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
      const actual = decimal.test(text) ? Number(text) : NaN;
      if (!Number.isFinite(actual)) {
        throw new AssertionFailure(`Expected a number in ${selector}`, expected, text);
      }
      const matches = actual >= expected - step.tolerance && actual <= expected + step.tolerance;
      return compare(expected, actual, matches, `Numeric value did not match for ${selector}`);
    }
  }
  return {};
}

function errorDetails(error) {
  return {
    status: error instanceof AssertionFailure ? 'failed' : 'error',
    expected: error.expected ?? null,
    actual: error.actual ?? null,
    errorMessage: error.message,
    errorCode: error.code ?? 'EXECUTION_ERROR',
  };
}

async function runTest(definition, options = {}) {
  const start = performance.now();
  const result = {
    status: 'passed', steps: [], failedStepIndex: null, expected: null, actual: null,
    errorMessage: null, errorCode: null, screenshotPath: null, screenshotError: null,
    durationMs: 0,
  };
  try {
    const plan = prepareTest(definition, options);
    const connector = options.connector ?? createSeleniumConnector();
    await connector.withSession({trustedOrigins: plan.trustedOrigins}, async browser => {
      for (const [index, step] of plan.steps.entries()) {
        const stepStart = performance.now();
        const record = {index, action: step.action, status: 'passed', expected: null, actual: null,
          errorMessage: null, errorCode: null};
        try {
          Object.assign(record, await executeStep(browser, step));
        } catch (error) {
          const details = errorDetails(error);
          Object.assign(record, details);
          Object.assign(result, details, {failedStepIndex: index});
        }
        record.durationMs = Math.round(performance.now() - stepStart);
        result.steps.push(record);
        if (record.status !== 'passed') break;
      }
      if (result.status !== 'passed') {
        const directory = options.screenshotDirectory ?? join(tmpdir(), 'flagtest-screenshots');
        try {
          result.screenshotPath = await browser.screenshot(resolve(directory, `${randomUUID()}.png`));
        } catch (error) {
          result.screenshotError = error.message;
        }
      }
    });
  } catch (error) {
    result.status = 'error';
    result.errorMessage = error.message;
    result.errorCode = error.code ?? 'EXECUTION_ERROR';
    result.failedStepIndex ??= error.stepIndex ?? null;
  }
  result.durationMs = Math.round(performance.now() - start);
  return result;
}

module.exports = {prepareTest, runTest, TestValidationError, AssertionFailure};
