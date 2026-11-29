'use strict';

const express = require('express');
const {renderCart} = require('./cart-page');

const PRODUCT_PRICE_CENTS = 100_000;
const MAX_QUANTITY = Math.floor(Number.MAX_SAFE_INTEGER / (PRODUCT_PRICE_CENTS * 100));
const FLAGS = ['discount_enabled', 'tax_enabled', 'new_checkout'];

const environmentKey = process.env.FLAGSMITH_TEST_ENVIRONMENT_KEY;
if (!environmentKey) throw new Error('Set FLAGSMITH_TEST_ENVIRONMENT_KEY for the demo cart');
const flagsUrl = new URL('/api/v1/flags/', process.env.FLAGSMITH_BASE_URL);

async function readFlags() {
  const response = await fetch(flagsUrl, {
    headers: {Accept: 'application/json', 'X-Environment-Key': environmentKey},
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Flagsmith SDK API returned HTTP ${response.status}`);
  }
  const payload = await response.json();
  if (!Array.isArray(payload)) throw new Error('Flagsmith SDK API returned an invalid flag list');
  const states = new Map(payload.map(state => [state.feature?.name, state.enabled]));
  return Object.fromEntries(FLAGS.map(name => {
    const enabled = states.get(name);
    if (typeof enabled !== 'boolean') throw new Error(`Missing Flagsmith state for ${name}`);
    return [name, enabled];
  }));
}

function quote(quantity, flags) {
  const subtotal = PRODUCT_PRICE_CENTS * quantity;
  const discount = flags.discount_enabled ? Math.round(subtotal * 10 / 100) : 0;
  const discountedSubtotal = subtotal - discount;
  // Intentional bug. The new checkout calculates tax on the original subtotal.
  const taxableSubtotal = flags.new_checkout ? subtotal : discountedSubtotal;
  const tax = flags.tax_enabled ? Math.round(taxableSubtotal * 18 / 100) : 0;
  return {subtotal, discount, tax, total: discountedSubtotal + tax};
}

const app = express();
app.disable('x-powered-by');
app.disable('etag');
app.use((_, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

function sendCart(res, quantity, totals, status) {
  return res.send(renderCart({quantity, price: PRODUCT_PRICE_CENTS, totals, status,
    maxQuantity: MAX_QUANTITY}));
}

async function showQuote(res, quantity, status) {
  let flags;
  try {
    flags = await readFlags();
  } catch (error) {
    console.error('Could not read checkout flags:', error.message);
    return sendCart(res.status(503), quantity, null, 'Checkout flags are unavailable.');
  }
  return sendCart(res, quantity, quote(quantity, flags), status);
}

app.get('/health', (_, res) => res.json({status: 'ok'}));
app.get('/', (_, res) => showQuote(res, 1, 'Ready to check out.'));

app.post('/checkout', express.urlencoded({extended: false, limit: '1kb'}), (req, res) => {
  const rawQuantity = req.body?.quantity;
  const quantity = typeof rawQuantity === 'string' && /^\d+$/.test(rawQuantity)
    ? Number(rawQuantity) : NaN;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    return sendCart(res.status(400), 1, null, 'Enter a valid positive whole quantity.');
  }
  return showQuote(res, quantity, 'Checkout calculated.');
});

if (process.env.SAMPLE_APP_ENABLE_TEST_ENDPOINT === 'true') {
  app.get('/__test/flags', async (_, res) => {
    try {
      res.json({flags: await readFlags()});
    } catch (error) {
      console.error('Could not read probe flags:', error.message);
      res.status(503).json({error: 'Checkout flags are unavailable'});
    }
  });
}

app.listen(3000, process.env.SAMPLE_APP_HOST ?? '127.0.0.1', () => {
  console.log('FlagTest sample cart is listening on port 3000');
});
