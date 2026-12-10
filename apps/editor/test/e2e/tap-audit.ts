import type { Page } from '@playwright/test';

/** Every control a thumb can press that is smaller than 44×44px: buttons, links, inputs, selects, summaries and menu items that
    are drawn and visible. Links inside the article's own text are prose, and a checkbox or radio inside a label is pressed
    through its label, so the label is measured instead. */
export const smallTargets = (page: Page) => page.evaluate(() => {
  const SELECTOR = 'button, a[href], input:not([type="hidden"]), select, textarea, summary, [role="menuitem"], [role="option"], [role="radio"], [role="tab"]';
  const small: string[] = [];
  for (const el of document.querySelectorAll<HTMLElement>(SELECTOR)) {
    if (el.closest('.ProseMirror, [aria-hidden="true"], [inert]')) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    let box = el.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    if (el instanceof HTMLInputElement && /^(checkbox|radio)$/.test(el.type)) {
      const label = el.closest('label');
      if (!label) { small.push(`unlabelled ${el.type}`); continue; }
      box = label.getBoundingClientRect();
    }
    if (box.width < 44 - 0.5 || box.height < 44 - 0.5) {
      const name = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 24);
      small.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')} "${name}" ${Math.round(box.width)}×${Math.round(box.height)}`);
    }
  }
  return small;
});
