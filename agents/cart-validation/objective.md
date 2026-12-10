# Cart Validation Agent

## What this agent owns
The cart of the IQC Shop: the items listed and the subtotal, before any coupon.

## Scope
- Included: adding products, the cart item list, subtotal, discount and total without a coupon.
- Excluded: coupons (owned by coupon-pricing and coupon-rejections).

## Acceptance criteria
CART-1 to CART-4 in `docs/features/cart.md`. Expected values come from that file and its worked examples.

## Required evidence
Every criterion is covered by at least one test tagged with its ID. Each test asserts a value from the spec.

## Safety boundaries
Never change the app, the spec or the shared page objects. Never weaken an assertion.
