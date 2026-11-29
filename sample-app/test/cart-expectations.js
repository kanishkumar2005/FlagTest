'use strict';

function correctTotals(quantity, flags) {
  const subtotal = 1000 * quantity;
  const discountedSubtotal = (flags.discount_enabled ? 900 : 1000) * quantity;
  const tax = (flags.tax_enabled ? 18 : 0) * (discountedSubtotal / 100);
  return {subtotal, discount: subtotal - discountedSubtotal, tax, total: discountedSubtotal + tax};
}

module.exports = {correctTotals};
