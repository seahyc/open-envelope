import type { Env, Hono } from 'hono';
import { z } from 'zod';
import { WEALTH_KINDS, type CfoService } from '../services/cfo-service.js';

const DAY_MS = 86_400_000;

const placeSchema = z.object({
  name: z.string().trim().min(1).max(60),
  kind: z.enum(WEALTH_KINDS),
  annualRatePercent: z.number().min(0).max(100).nullish(),
});
const balanceSchema = z.object({
  balanceCents: z.number().int().min(-1e12).max(1e12),
  asOf: z.number().int().positive(),
});

/** The home screen's facts, and the two things the owner tells it: where money sits, and how much. */
export function registerCfoRoutes<E extends Env>(app: Hono<E>, cfo: CfoService): void {
  app.get('/api/cfo', (c) => c.json(cfo.snapshot()));

  app.get('/api/cfo/balance-suggestions', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ suggestions: await cfo.balanceSuggestions() });
  });

  app.post('/api/cfo/places', async (c) => {
    const parsed = placeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Give the place a name and a type.' }, 400);
    const { name, kind, annualRatePercent } = parsed.data;
    return c.json({ id: cfo.savePlace({ name, kind, annualRateBps: annualRatePercent == null ? null : Math.round(annualRatePercent * 100) }) });
  });

  app.post('/api/cfo/places/:id/balance', async (c) => {
    const parsed = balanceSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Enter the balance as a number.' }, 400);
    if (parsed.data.asOf > Date.now() + DAY_MS) return c.json({ error: 'The date is in the future.' }, 400);
    return cfo.recordBalance(c.req.param('id'), parsed.data.balanceCents, parsed.data.asOf)
      ? c.json(cfo.snapshot())
      : c.json({ error: 'That place is not listed.' }, 404);
  });

  app.post('/api/cfo/places/:id/close', (c) =>
    cfo.closePlace(c.req.param('id')) ? c.json(cfo.snapshot()) : c.json({ error: 'That place is not listed.' }, 404));
}
