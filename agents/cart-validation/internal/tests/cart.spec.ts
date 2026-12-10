import { test, expect } from '../../../../shared/fixtures';

// Owned by the cart-validation agent. Expected values come from docs/features/cart.md.

test('an empty cart shows zero everywhere', { tag: '@CART-1' }, async ({ checkout }) => {
  await expect(checkout.subtotal).toHaveText('₹0');
  await expect(checkout.discount).toHaveText('₹0');
  await expect(checkout.total).toHaveText('₹0');
});

test('an added product appears in the cart with its price', { tag: '@CART-2' }, async ({ checkout }) => {
  await checkout.addItem('Laptop bag');
  await expect(checkout.cartItems).toHaveText(['Laptop bag · ₹1000']);
});

test('the subtotal adds up every item', { tag: '@CART-3' }, async ({ checkout }) => {
  await checkout.addItem('Laptop bag');
  await checkout.addItem('Wireless mouse');
  await checkout.addItem('USB cable');
  await expect(checkout.subtotal).toHaveText('₹1700');
});

test('the same product can be added twice', { tag: '@CART-3' }, async ({ checkout }) => {
  await checkout.addItem('Wireless mouse');
  await checkout.addItem('Wireless mouse');
  await expect(checkout.subtotal).toHaveText('₹1000');
});

test('without a coupon the total equals the subtotal', { tag: '@CART-4' }, async ({ checkout }) => {
  await checkout.addItem('Laptop bag');
  await checkout.addItem('Wireless mouse');
  await expect(checkout.discount).toHaveText('₹0');
  await expect(checkout.total).toHaveText('₹1500');
});
