import { test, expect } from "@playwright/test";

// Runs against MockRepository (see playwright.config.ts) - the same
// offline-demo code path real users hit when EXPO_PUBLIC_API_URL is empty.
//
// Each step below uses a fresh page.goto() rather than clicking through the
// tab bar: Expo Router's web tab navigator keeps previously-visited tab
// screens mounted underneath the active one, and their leftover product
// cards can overlap and intercept clicks on the current screen. A full
// navigation only mounts the target screen, avoiding that.
test("browse a product, add to cart, and complete checkout", async ({ page }) => {
  await page.goto("/shop");
  await expect(page.getByText("Our Collection")).toBeVisible();

  await page.getByText("Add", { exact: true }).first().click();

  await page.goto("/cart");

  await page.getByText("Checkout Details").click();

  await page.getByPlaceholder("e.g. Ananya Sharma").fill("Test User");
  await page.getByPlaceholder("10-digit number").fill("9876543210");
  await page.getByPlaceholder("Flat / House / Street Name").fill("221B Baker Street");
  await page.getByPlaceholder("e.g. Bengaluru").fill("Bengaluru");
  await page.getByPlaceholder("Karnataka").fill("Karnataka");
  await page.getByPlaceholder("6-digit PIN").fill("560001");

  await page.getByText("Continue to Payment").click();

  // Cash on Delivery is selected by default.
  await page.getByText("Pay & Place Order").click();

  await expect(page.getByText("Thank You For Your Order")).toBeVisible();
  await expect(page.getByText(/PP-ORD-/)).toBeVisible();
});
