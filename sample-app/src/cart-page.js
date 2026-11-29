'use strict';

function amount(cents) {
  return cents === undefined ? '—' : (cents / 100).toFixed(2);
}

function renderCart({quantity, price, totals, status, maxQuantity}) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>FlagTest Shopping Cart</title>
  <style>
    body { margin: 0; padding: 2rem 1rem; background: #f4f6f8; color: #18212b; font: 1rem/1.5 system-ui, sans-serif; }
    main { max-width: 32rem; margin: auto; padding: 1.5rem; border: 1px solid #d5dce3; border-radius: .5rem; background: white; }
    h1 { margin: 0 0 .5rem; }
    form { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
    input, button { padding: .5rem .75rem; border: 1px solid #64748b; border-radius: .25rem; font: inherit; }
    input { width: 7rem; }
    button { background: #174c68; color: white; cursor: pointer; }
    dl div { display: flex; justify-content: space-between; gap: 1rem; padding: .35rem 0; }
    dd { margin: 0; font-variant-numeric: tabular-nums; }
    .total { border-top: 1px solid #d5dce3; font-weight: 700; }
    #status { margin-bottom: 0; color: #475569; }
  </style>
</head>
<body>
  <main>
    <h1>Shopping cart</h1>
    <p>Unit price <strong>${amount(price)}</strong></p>
    <form method="post" action="/checkout">
      <label for="quantity">Quantity</label>
      <input id="quantity" name="quantity" type="number" min="1" max="${maxQuantity}" step="1" value="${quantity}" required>
      <button id="checkout" type="submit">Checkout</button>
    </form>
    <dl>
      <div><dt>Subtotal</dt><dd id="subtotal">${amount(totals?.subtotal)}</dd></div>
      <div><dt>Discount</dt><dd id="discount">${amount(totals?.discount)}</dd></div>
      <div><dt>Tax</dt><dd id="tax">${amount(totals?.tax)}</dd></div>
      <div class="total"><dt>Total</dt><dd id="total">${amount(totals?.total)}</dd></div>
    </dl>
    <p id="status" role="status">${status}</p>
  </main>
</body>
</html>`;
}

module.exports = {renderCart};
