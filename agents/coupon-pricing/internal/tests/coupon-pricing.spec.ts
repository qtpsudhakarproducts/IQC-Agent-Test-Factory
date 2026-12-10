import { test, expect } from '../../../../shared/fixtures';

// Owned by the coupon-pricing agent. Expected values come from docs/features/coupons.md (worked examples).

test('SAVE10 gives 10% off the subtotal', { tag: ['@AC-1', '@AC-2'] }, async ({ checkout }) => {
  await checkout.addItem('Laptop bag');
  await checkout.applyCoupon('SAVE10');
  await expect(checkout.discount).toHaveText('₹100');
  await expect(checkout.total).toHaveText('₹900');
});

test('FLAT100 takes ₹100 off once', { tag: '@AC-2' }, async ({ checkout }) => {
  await checkout.addItem('Laptop bag');
  await checkout.applyCoupon('FLAT100');
  await expect(checkout.discount).toHaveText('₹100');
  await expect(checkout.total).toHaveText('₹900');
});

test('a new coupon replaces the old one', { tag: '@AC-3' }, async ({ checkout }) => {
  await checkout.addItem('Laptop bag');
  await checkout.applyCoupon('SAVE10');
  await checkout.applyCoupon('FLAT100');
  await expect(checkout.discount).toHaveText('₹100');
  await expect(checkout.total).toHaveText('₹900');
});

test('adding an item after a coupon recalculates the discount', { tag: '@AC-7' }, async ({ checkout }) => {
  await checkout.addItem('Laptop bag');
  await checkout.applyCoupon('SAVE10');
  await checkout.addItem('Wireless mouse');
  await expect(checkout.subtotal).toHaveText('₹1500');
  await expect(checkout.discount).toHaveText('₹150');
  await expect(checkout.total).toHaveText('₹1350');
});
