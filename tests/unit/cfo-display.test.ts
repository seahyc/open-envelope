import { describe, expect, it } from 'vitest';
import { missingInputs, oneOffMonths, type MissingInputsView } from '../../src/client/cfo-display.js';
import type { CfoSnapshot } from '../../src/server/services/cfo-service.js';

const flow = (over: Partial<MissingInputsView['flow']> = {}): MissingInputsView['flow'] => ({
  basis: ['2026-06'],
  current: true,
  leavesOut: [],
  savingsRate: 0.4,
  monthlyInCents: 500000,
  unsortedInCents: 0,
  unsortedShare: 0,
  ...over,
});

const view = (over: Partial<MissingInputsView> = {}): MissingInputsView => ({
  places: [{ name: 'Bank', source: 'statements', kind: 'cash', balanceCents: 600000, status: 'current', missingMonths: [], unreconciledMonths: [] }],
  netWorth: { missing: [], behind: [], unlisted: [] },
  flow: flow(),
  ...over,
});

describe('what is missing before the savings rate', () => {
  it('is empty when every input is complete', () => {
    expect(missingInputs(view())).toEqual([]);
  });

  it('lists every incomplete input, with rate inputs before balance gaps', () => {
    const lines = missingInputs(view({
      places: [
        { name: 'Bank', source: 'statements', kind: 'cash', balanceCents: 600000, status: 'behind', missingMonths: ['2026-07', '2026-08'], unreconciledMonths: ['2026-05'] },
        { name: 'Broker', source: 'entered', kind: 'invested', balanceCents: null, status: 'no-data', missingMonths: [], unreconciledMonths: [] },
      ],
      netWorth: { missing: ['Broker'], behind: ['Bank'], unlisted: ['a large payment'] },
      flow: flow({
        basis: ['2026-04', '2026-05', '2026-06'],
        current: false,
        leavesOut: ['Wallet'],
        unsortedInCents: 123400,
        unsortedShare: 0.12,
      }),
    }));
    expect(lines).toEqual([
      'Missing statements for Bank: Jul 2026 to Aug 2026.',
      'The Bank statement for May 2026 does not add up, so no figure uses it.',
      'Income and spending stop at Jun 2026, so there is no savings rate yet.',
      'Not in income or spending (no statements here): Wallet.',
      'S$1,234 came in with no category and is not counted as income.',
      '12% of recent spending has no category yet; it is counted as spending.',
      'Net worth leaves out Broker (no balance yet).',
      'Balances getting old: Bank.',
      'Net worth has nothing for a large payment.',
    ]);
  });

  it('says no month is complete and no income is recorded when applicable', () => {
    const lines = missingInputs(view({ flow: flow({ basis: [], current: false, monthlyInCents: null, savingsRate: null }) }));
    expect(lines[0]).toMatch(/^No complete month yet/);
    const noIncome = missingInputs(view({ flow: flow({ monthlyInCents: 0, savingsRate: null }) }));
    expect(noIncome).toContain('No income is recorded in the latest complete months, so the savings rate cannot be worked out.');
  });
});

describe('one-off month marks', () => {
  it('marks only months with a one-off amount', () => {
    const months = [
      { month: '2026-05', inCents: 1, outCents: 1, oneOffCents: 0, unsortedOutCents: 0 },
      { month: '2026-06', inCents: 1, outCents: 1, oneOffCents: 250000, unsortedOutCents: 0 },
    ] as CfoSnapshot['flow']['months'];
    expect(oneOffMonths({ months })).toEqual(new Set(['2026-06']));
  });
});
