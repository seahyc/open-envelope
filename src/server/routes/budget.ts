import type { Context, Env, Hono } from 'hono';
import { z } from 'zod';
import { BudgetError, type BudgetService } from '../services/budget-service.js';

const cents = z.number().int().min(0).max(1e9);
const startSchema = z.object({ amounts: z.record(z.string().max(200), cents) });
const amountSchema = z.object({ monthlyCents: cents });
const moveSchema = z.object({ fromId: z.string().max(64), toId: z.string().max(64), cents: cents.min(1) });

/** The budget a person sees and changes. The privacy guard in index.ts keeps reads to those shared with and writes to the owner. */
export function registerBudgetRoutes<E extends Env>(app: Hono<E>, budget: BudgetService): void {
  /** Does the change and answers with the budget as it now stands. */
  const change = async <T>(c: Context, schema: z.ZodType<T> | null, act: (body: T) => void) => {
    const parsed = schema?.safeParse(await c.req.json().catch(() => null));
    if (parsed && !parsed.success) return c.json({ message: 'Enter the amount as a number.' }, 400);
    try {
      act(parsed?.data as T);
      return c.json(budget.state());
    } catch (error) {
      if (error instanceof BudgetError) return c.json({ message: error.message }, error.status);
      throw error;
    }
  };

  app.get('/api/budget', (c) => c.json(budget.state(c.req.query('again') === '1')));
  app.post('/api/budget/start', (c) => change(c, startSchema, (body) => budget.start(body.amounts)));
  app.put('/api/budget/lines/:id', (c) => change(c, amountSchema, (body) => budget.setAmount(c.req.param('id'), body.monthlyCents)));
  app.post('/api/budget/move', (c) => change(c, moveSchema, (body) => budget.moveMoney(body.fromId, body.toId, body.cents)));
  app.post('/api/budget/proposals/:id/accept', (c) => change(c, null, () => budget.decide(c.req.param('id'), true)));
  app.post('/api/budget/proposals/:id/dismiss', (c) => change(c, null, () => budget.decide(c.req.param('id'), false)));
}
