# Coupons at checkout

The spec for coupon behaviour: the source of truth for expected values.
Tests assert these acceptance criteria (AC-1 to AC-7).
If the app and this document disagree, the app has a defect until a person
(the product owner) says otherwise.

## Products

| Product         | Price |
|-----------------|-------|
| Laptop bag      | ₹1000 |
| Wireless mouse  | ₹500  |
| USB cable       | ₹200  |

## Coupon codes

| Code       | Type        | Value | Minimum subtotal | Status  |
|------------|-------------|-------|------------------|---------|
| SAVE10     | Percentage  | 10%   | ₹500             | Active  |
| FLAT100    | Flat amount | ₹100  | ₹500             | Active  |
| EXPIRED20  | Percentage  | 20%   | none             | Expired |

## Acceptance criteria

Numbered as AC-1 to AC-7. Tests carry the tag of the criterion they cover, for example `@AC-2`.


1. Discount for a percentage coupon = subtotal × percentage, rounded to the nearest rupee.
2. A coupon is applied **once**. Total = subtotal − discount.
3. Only one coupon at a time. Applying a new one replaces the old one.
4. Below the minimum subtotal the coupon is rejected with:
   "Add items worth ₹<minimum> to use this coupon."
5. An expired coupon is rejected with "This coupon has expired." and the total does not change.
6. An unknown code is rejected with "This coupon code is not valid."
7. When items are added after a coupon, the discount is recalculated on the new subtotal.

## Worked examples

| Cart                        | Coupon    | Subtotal | Discount | Total |
|-----------------------------|-----------|----------|----------|-------|
| Laptop bag                  | SAVE10    | ₹1000    | ₹100     | ₹900  |
| Laptop bag                  | FLAT100   | ₹1000    | ₹100     | ₹900  |
| Laptop bag + Wireless mouse | SAVE10    | ₹1500    | ₹150     | ₹1350 |
| Laptop bag                  | EXPIRED20 | ₹1000    | ₹0       | ₹1000 |
| USB cable                   | SAVE10    | ₹200     | ₹0       | ₹200 (rejected: minimum ₹500) |
| Laptop bag                  | HELLO     | ₹1000    | ₹0       | ₹1000 (rejected: not valid) |
| Laptop bag, SAVE10, then FLAT100 | FLAT100 | ₹1000 | ₹100 | ₹900 (FLAT100 replaces SAVE10) |
| Laptop bag, SAVE10, then add Wireless mouse | SAVE10 | ₹1500 | ₹150 | ₹1350 |
