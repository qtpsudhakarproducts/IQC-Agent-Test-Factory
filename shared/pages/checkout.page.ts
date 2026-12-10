import { type Page, type Locator } from '@playwright/test';

// Shared capability: every agent drives the shop through this page object.
// Agents add methods here through a proposed change; they do not copy it into their own folder.
export class CheckoutPage {
  readonly subtotal: Locator;
  readonly discount: Locator;
  readonly total: Locator;
  readonly couponMessage: Locator;
  readonly cartItems: Locator;

  constructor(private readonly page: Page) {
    this.subtotal = page.getByTestId('subtotal');
    this.discount = page.getByTestId('discount');
    this.total = page.getByTestId('total');
    this.couponMessage = page.getByRole('status');
    this.cartItems = page.getByRole('list', { name: 'Cart items' }).getByRole('listitem');
  }

  async open() {
    await this.page.goto('/');
  }

  async addItem(name: string) {
    await this.page.getByRole('button', { name: `Add ${name}` }).click();
  }

  async applyCoupon(code: string) {
    await this.page.getByLabel('Coupon code').fill(code);
    await this.page.getByRole('button', { name: 'Apply coupon' }).click();
  }
}
