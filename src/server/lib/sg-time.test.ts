import { afterEach, describe, expect, it } from 'vitest';
import { defaultRegistry } from '../adapters/registry.js';
import { endOfSgDay, parseSgDate, sgDate, sgDay, sgMonth } from './sg-time.js';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const ZONES = ['UTC', 'Asia/Singapore', 'America/Los_Angeles', 'Pacific/Auckland'];
const original = process.env.TZ;

function inEachZone<T>(fn: () => T): T[] {
  return ZONES.map((zone) => {
    process.env.TZ = zone;
    return fn();
  });
}

describe('Singapore calendar days', () => {
  afterEach(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });

  it('is a real change of zone in this process', () => {
    expect(new Set(inEachZone(() => new Date(2026, 6, 1).getTime())).size).toBe(ZONES.length);
  });

  it('builds, reads and ends days the same everywhere', () => {
    for (const ts of inEachZone(() => sgDate(2026, 6, 1).getTime())) expect(ts).toBe(Date.parse('2026-07-01T00:00:00+08:00'));
    expect(new Set(inEachZone(() => `${sgMonth(sgDate(2026, 6, 1))}-${sgDay(sgDate(2026, 6, 1))}`))).toEqual(new Set(['6-1']));
    expect(endOfSgDay(sgDate(2026, 6, 1).getTime())).toBe(Date.parse('2026-07-01T23:59:59.999+08:00'));
    expect(endOfSgDay(sgDate(2026, 6, 1, 23, 59).getTime())).toBe(Date.parse('2026-07-01T23:59:59.999+08:00'));
  });

  it('reads strings as Singapore time unless they name a zone', () => {
    const day = Date.parse('2026-07-01T00:00:00+08:00');
    for (const text of ['2026-07-01', '01 Jul 2026', '07/01/2026', '2026-07-01T00:00:00']) {
      expect(new Set(inEachZone(() => parseSgDate(text))), text).toEqual(new Set([day]));
    }
    expect(parseSgDate('Wed, 01 Jul 2026 00:00:00 +0000')).toBe(Date.parse('2026-07-01T00:00:00Z'));
    expect(parseSgDate('2026-07-01T00:00:00Z')).toBe(Date.parse('2026-07-01T00:00:00Z'));
    expect(parseSgDate('not a date')).toBeNaN();
  });

  it('gives every sample statement the same dates in every zone', async () => {
    const files = ['fixtures/layouts', 'fixtures/singapore'].flatMap((dir) =>
      readdirSync(join(process.cwd(), dir)).filter((name) => /\.(txt|csv)$/.test(name)).map((name) => join(dir, name)));
    let dated = 0;
    for (const file of files) {
      const content = readFileSync(join(process.cwd(), file));
      const seen = new Set<string>();
      for (const zone of ZONES) {
        process.env.TZ = zone;
        const best = await defaultRegistry.findBestAdapter(content, file, file.endsWith('.csv') ? 'text/csv' : 'text/plain');
        if (!best) continue;
        const parsed = await best.adapter.parse(content, 'x');
        if (Array.isArray(parsed)) continue;
        const periods = parsed.statementPeriods ?? (parsed.statementPeriod ? [parsed.statementPeriod] : []);
        dated += parsed.observations.length;
        seen.add(JSON.stringify([parsed.observations.map((o) => o.timestamp), periods.map((p) => [p.startDate, p.endDate])]));
      }
      expect(seen.size, file).toBeLessThanOrEqual(1);
    }
    expect(dated).toBeGreaterThan(50);
  });
});
