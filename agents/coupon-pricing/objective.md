# Coupon Pricing Agent

## What this agent owns
The money side of coupons: the discount and the total when a valid coupon is applied.

## Scope
- Included: percentage and flat coupons (SAVE10, FLAT100), applying a coupon once, replacing a coupon,
  recalculation when items are added after a coupon.
- Excluded: rejected coupons and their messages (owned by coupon-rejections).

## Acceptance criteria
AC-1, AC-2, AC-3 and AC-7 in `docs/features/coupons.md`. Use the worked examples for expected values.

## Required evidence
Every criterion is covered by at least one test tagged with its ID, asserting the subtotal, discount or total.

## Safety boundaries
If the app disagrees with the spec, the app has a defect: leave the test failing and classify it.
Never change the app, the spec or the shared page objects. Never weaken an assertion.
