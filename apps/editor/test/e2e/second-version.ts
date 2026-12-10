import type { Page } from '@playwright/test';

/** A lone version offers no switcher (R4-F4). Tests that reload the open draft through the switcher give it a second version to
    sit beside, then pick the open one (`.switcher > button[aria-current="true"]`, the first row). */
export const withSecondVersion = (page: Page) => page.route('**/api/targets', async route => {
  const response = await route.fetch();
  const targets = await response.json();
  await route.fulfill({ response, json: [...targets, { ...targets[0], id: 'another-version', title: '別の版' }] });
});
