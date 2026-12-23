import type { Env, Hono } from 'hono';
import { z } from 'zod';
import { WEALTH_KINDS, type CfoService } from '../services/cfo-service.js';
import { BUCKETS, type PlanSettingsStore } from '../services/levels.js';
import type { SortingService } from '../services/sorting-service.js';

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

const planSchema = z.object({
  withdrawalRate: z.number().min(0.02).max(0.08),
  buckets: z.record(z.string().max(200), z.enum(BUCKETS as [string, ...string[]])),
  luxuries: z.array(z.object({
    name: z.string().trim().min(1).max(60),
    yearlyCents: z.number().int().min(1).max(1e12),
    level: z.enum(['freedom', 'absolute']),
  })).max(20),
}).partial().strict();
const answerSchema = z.object({
  transactionIds: z.array(z.string().max(64)).min(1).max(1000),
  categoryId: z.string().min(1).max(200),
  remember: z.boolean(),
});

/** The home screen's facts, and the two things the owner tells it: where money sits, and how much. */
export function registerCfoRoutes<E extends Env>(app: Hono<E>, cfo: CfoService, plan: PlanSettingsStore, sorting: SortingService): void {
  app.get('/api/cfo', (c) => c.json(cfo.snapshot()));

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

  app.put('/api/cfo/plan', async (c) => {
    const parsed = planSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Check the numbers and try again.' }, 400);
    plan.save(parsed.data as Parameters<PlanSettingsStore['save']>[0]);
    return c.json(cfo.snapshot());
  });

  app.get('/api/cfo/questions', (c) => c.json(sorting.questions()));
  app.get('/api/cfo/categories', (c) => c.json(sorting.categories()));
  app.post('/api/cfo/questions/again', (c) => {
    sorting.askAgain();
    return c.json(sorting.questions());
  });
  app.post('/api/cfo/questions/later', async (c) => {
    const body = await c.req.json().catch(() => null) as { key?: unknown } | null;
    if (typeof body?.key !== 'string' || body.key.length > 300) return c.json({ error: 'Which question?' }, 400);
    sorting.later(body.key);
    return c.json(sorting.questions());
  });

  app.get('/api/cfo/activity', (c) => c.json(sorting.activity({
    search: c.req.query('q')?.slice(0, 100), filter: c.req.query('filter'), before: c.req.query('before'),
  })));
  app.post('/api/cfo/sort', async (c) => {
    const parsed = answerSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Pick a category.' }, 400);
    try {
      return c.json(sorting.answer(parsed.data.transactionIds, parsed.data.categoryId, parsed.data.remember));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Not saved.' }, 400);
    }
  });
  app.post('/api/cfo/sort/undo', async (c) => {
    const body = await c.req.json().catch(() => null) as { undoId?: unknown } | null;
    try {
      return c.json({ restored: sorting.undo(String(body?.undoId ?? '')) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Not undone.' }, 404);
    }
  });
}
