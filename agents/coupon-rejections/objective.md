# Coupon Rejections Agent

## What this agent owns
Coupons that must be rejected: the message shown and the total left unchanged.

## Scope
- Included: below the minimum subtotal, expired coupons, unknown codes.
- Excluded: valid coupons and discount amounts (owned by coupon-pricing).

## Acceptance criteria
AC-4, AC-5 and AC-6 in `docs/features/coupons.md`. Messages must match the spec word for word.

## Required evidence
Every criterion is covered by at least one test tagged with its ID, asserting the message and the total.

## Safety boundaries
Never change the app, the spec or the shared page objects. Never weaken an assertion.

## Note
This agent starts with no tests on purpose: run ATF with a provider (claude or copilot) to watch it write them.
