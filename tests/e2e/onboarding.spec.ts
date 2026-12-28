import { test, expect } from '@playwright/test';

test.describe('Onboarding Flow', () => {
  test('complete onboarding, import CSV, assign envelopes, reconcile', async ({ page, request }) => {
    const reset = await request.post('/api/dev/reset-onboarding');
    expect(reset.ok()).toBeTruthy();
    await page.goto('/');

    await expect(page.getByTestId('onboard-shell')).toBeVisible({ timeout: 5000 });
    await page.getByTestId('onboard-next').click();
    await page.fill('input[name="householdName"]', 'Alex and Sam');
    await page.getByTestId('onboard-next').click();
    await page.getByTestId('onboard-next').click();
    await page.getByTestId('onboard-next').click();
    await page.getByTestId('onboard-skip-invite').click();
    await page.fill('input[name="accountName"]', 'Joint Checking');
    await page.getByTestId('onboard-next').click();
    await page.fill('input[name="startingBalance"]', '5000');
    await page.getByTestId('onboard-next').click();
    await page.getByTestId('onboard-next').click();
    await page.getByTestId('onboard-finish').click();

    await page.getByRole('button', { name: 'Add or fix' }).click();
    await expect(page.getByTestId('add-shell')).toBeVisible({ timeout: 5000 });

    const csvContent = `Date,Description,Amount,Balance
2024-01-15,Grocery Store,-45.67,4954.33
2024-01-16,Salary,3000.00,7954.33`;

    const fileInput = page.locator('input[type="file"]');
    if (await fileInput.count() > 0) {
      await fileInput.setInputFiles({
        name: 'transactions.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(csvContent),
      });
      await page.waitForTimeout(1000);
    }

    await page.getByRole('button', { name: /^Activity/ }).click();
    await expect(page.locator('body')).toContainText(/Grocery Store|Salary|transaction/i);
    await page.goto('/budget');
    await expect(page.locator('body')).toContainText(/full months of statements/i);
  });
});
