import { test as base, expect } from '@playwright/test';
import { CheckoutPage } from './pages/checkout.page';

// Shared fixture for every agent's tests: import { test, expect } from '../../../../shared/fixtures'.
export const test = base.extend<{ checkout: CheckoutPage }>({
  checkout: async ({ page }, use) => {
    const checkout = new CheckoutPage(page);
    await checkout.open();
    await use(checkout);
  },
});

export { expect };
