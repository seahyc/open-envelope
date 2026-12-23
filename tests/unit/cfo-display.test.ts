import { describe, expect, it } from 'vitest';
import { oneOffMonths } from '../../src/client/cfo-display.js';
import type { CfoSnapshot } from '../../src/server/services/cfo-service.js';

describe('one-off month marks', () => {
  it('marks only months with a one-off amount', () => {
    const months = [
      { month: '2026-05', inCents: 1, outCents: 1, oneOffCents: 0, unsortedOutCents: 0 },
      { month: '2026-06', inCents: 1, outCents: 1, oneOffCents: 250000, unsortedOutCents: 0 },
    ] as CfoSnapshot['flow']['months'];
    expect(oneOffMonths({ months })).toEqual(new Set(['2026-06']));
  });
});
