// IQC Shop checkout logic.
// The acceptance criteria (the spec) live in docs/features/coupons.md.

const PRICES = { 'Laptop bag': 1000, 'Wireless mouse': 500, 'USB cable': 200 };

const COUPONS = {
  SAVE10:    { type: 'percent', value: 10, minSubtotal: 500, expired: false },
  FLAT100:   { type: 'flat',    value: 100, minSubtotal: 500, expired: false },
  EXPIRED20: { type: 'percent', value: 20, minSubtotal: 0,   expired: true },
};

const state = { items: [], coupon: null, subtotal: 0, discount: 0, total: 0 };

const rupees = (n) => '₹' + n;

function recalc() {
  state.subtotal = state.items.reduce((sum, name) => sum + PRICES[name], 0);
  state.total = state.subtotal - state.discount;
  render();
}

function addItem(name) {
  state.items.push(name);
  if (state.coupon) {
    // Re-apply the coupon so the discount follows the new subtotal.
    applyCoupon(state.coupon, { silent: true });
  } else {
    recalc();
  }
}

function applyCoupon(code, { silent = false } = {}) {
  const message = document.getElementById('coupon-message');
  const coupon = COUPONS[code.trim().toUpperCase()];
  state.subtotal = state.items.reduce((sum, name) => sum + PRICES[name], 0);

  if (!coupon) return showMessage(message, 'This coupon code is not valid.', true);
  if (coupon.expired) return showMessage(message, 'This coupon has expired.', true);
  if (state.subtotal < coupon.minSubtotal) {
    return showMessage(message, `Add items worth ${rupees(coupon.minSubtotal)} to use this coupon.`, true);
  }

  state.coupon = code.trim().toUpperCase();
  if (coupon.type === 'percent') {
    state.discount = Math.round(state.subtotal * coupon.value / 100);
    state.total = state.subtotal - state.discount;
    state.discount += state.subtotal - state.total;
  } else {
    state.discount = coupon.value;
  }
  recalc();
  if (!silent) showMessage(message, `Coupon ${state.coupon} applied.`, false);
}

function showMessage(el, text, isError) {
  el.textContent = text;
  el.className = isError ? 'error' : 'ok';
}

function render() {
  const list = document.getElementById('cart-items');
  list.innerHTML = state.items.map((name) => `<li>${name} · ${rupees(PRICES[name])}</li>`).join('');
  document.getElementById('subtotal').textContent = rupees(state.subtotal);
  document.getElementById('discount').textContent = rupees(state.discount);
  document.getElementById('total').textContent = rupees(state.total);
}

document.querySelectorAll('button[data-product]').forEach((btn) =>
  btn.addEventListener('click', () => addItem(btn.dataset.product)));

document.getElementById('coupon-form').addEventListener('submit', (e) => {
  e.preventDefault();
  applyCoupon(document.getElementById('coupon').value);
});

render();
