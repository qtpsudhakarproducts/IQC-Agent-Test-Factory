# Cart

The spec for the cart: the source of truth for expected values.
Tests assert these acceptance criteria (CART-1 to CART-4).

Status: draft written for the ATF prototype. The product owner approves it.

## Products

| Product         | Price |
|-----------------|-------|
| Laptop bag      | ₹1000 |
| Wireless mouse  | ₹500  |
| USB cable       | ₹200  |

## Acceptance criteria

Numbered as CART-1 to CART-4. Tests carry the tag of the criterion they cover, for example `@CART-2`.

1. An empty cart shows subtotal ₹0, discount ₹0 and total ₹0.
2. An added product appears in the cart items as "<product> · ₹<price>".
3. Subtotal = the sum of the prices of all items in the cart. The same product can be added more than once.
4. Without a coupon, the discount is ₹0 and total = subtotal.

## Worked examples

| Cart                               | Subtotal | Discount | Total |
|------------------------------------|----------|----------|-------|
| (empty)                            | ₹0       | ₹0       | ₹0    |
| Laptop bag                         | ₹1000    | ₹0       | ₹1000 |
| Laptop bag + Wireless mouse        | ₹1500    | ₹0       | ₹1500 |
| Wireless mouse + Wireless mouse    | ₹1000    | ₹0       | ₹1000 |
| Laptop bag + Wireless mouse + USB cable | ₹1700 | ₹0     | ₹1700 |
