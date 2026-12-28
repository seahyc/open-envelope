import { useCallback, useEffect, useState } from 'react';
import { api, ApiClientError } from '../api';
import { LevelClimb } from '../components/LevelClimb';
import { MonthChart } from '../components/MonthChart';
import { formatDollars, formatListDate, formatSignedSgd } from '../format';
import type { CfoSnapshot } from '../../server/services/cfo-service';
import type { BudgetState } from '../../server/services/budget-service';
import type { ActivityRow } from '../../server/services/sorting-service';

const LATEST = 4;
const LAST_VISIT = 'oe-last-visit';
/** Coming back within the hour is the same visit. */
const SAME_VISIT_MS = 3_600_000;

const ACT_LABEL: Partial<Record<CfoSnapshot['action']['kind'], string>> = {
  'add-statements': 'Add statements',
  'enter-balances': 'Enter balances',
  'add-place': 'Add it',
  'sort-income': 'Sort deposits',
};

export interface HomeViewProps {
  onEnterBalances: () => void;
  onAdd: () => void;
  onActivity: () => void;
  onBudget: () => void;
}

export function HomeView({ onEnterBalances, onAdd, onActivity, onBudget }: HomeViewProps) {
  const [cfo, setCfo] = useState<CfoSnapshot | null>(null);
  const [budget, setBudget] = useState<BudgetState | null>(null);
  const [latest, setLatest] = useState<ActivityRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const [since] = useState(readLastVisit);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [snapshot, activity, plan] = await Promise.all([
        api<CfoSnapshot>('/api/cfo'),
        api<{ rows: ActivityRow[] }>('/api/cfo/activity').catch(() => ({ rows: [] })),
        api<BudgetState>('/api/budget').catch(() => null),
      ]);
      setCfo(snapshot);
      setLatest(activity.rows);
      setBudget(plan);
    } catch (err) {
      if (err instanceof ApiClientError && err.kind === 'session') return;
      setError(err instanceof Error ? err.message : 'Could not load your money.');
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 300);
    void load();
    return () => window.clearTimeout(timer);
  }, [load]);

  if (error) {
    return (
      <div className="error-card" role="alert" data-testid="home-error">
        ✕ {error}
        <div>
          <button type="button" className="btn btn-secondary" onClick={() => void load()}>Try again</button>
        </div>
      </div>
    );
  }
  if (!cfo) return slow ? <div className="skeleton" role="status">░░░░░░░░░░░░░░░░░░░░</div> : null;

  const { action, places } = cfo;
  const act = {
    'enter-balances': onEnterBalances, 'add-statements': onAdd, 'add-place': onAdd, 'sort-income': onActivity,
  }[action.kind as string];
  const fresh = since === null ? [] : latest.filter((row) => row.timestamp > since);
  const shown = (fresh.length > 0 ? fresh : latest).slice(0, LATEST);

  return (
    <div className="cfo home" data-testid="home-shell">
      <LevelClimb cfo={cfo} onCfo={setCfo} />

      <div className="home-side">
      <section className="cfo-next" data-testid="home-next">
        <div className="kicker">Next step</div>
        <h2>{action.title}</h2>
        <p>{action.evidence}</p>
        {act ? <button type="button" className="btn" onClick={act} data-testid="home-act">{ACT_LABEL[action.kind]}</button> : null}
      </section>

      <Facts cfo={cfo} />
      {budget && !budget.waiting ? <BudgetCard budget={budget} onBudget={onBudget} /> : null}

      {shown.length > 0 ? (
        <section data-testid="home-latest">
          <h2>{fresh.length > 0 ? `${fresh.length}${fresh.length === latest.length ? '+' : ''} new since your last visit` : 'Latest'}</h2>
          <ul className="plain-list">
            {shown.map((row) => (
              <li key={row.id} className="home-row">
                <span className="home-row-main">
                  <span>{row.payee}</span>
                  <span className="home-muted">{formatListDate(row.timestamp)} · {row.category ?? 'Not sorted'}</span>
                </span>
                <span className="amount">{formatSignedSgd(row.amountCents)}</span>
              </li>
            ))}
          </ul>
          <button type="button" className="link-btn" onClick={onActivity}>See all activity</button>
        </section>
      ) : null}

      </div>

      <MonthChart flow={cfo.flow} />
      {places.length === 0 ? <p className="home-muted">Add a statement to see where your money goes.</p> : null}
    </div>
  );
}

function BudgetCard({ budget: { started, safe, partial, move, proposals }, onBudget }: { budget: BudgetState; onBudget: () => void }) {
  return (
    <section data-testid="home-budget">
      <h2>{started ? 'Safe to spend' : 'Budget'}</h2>
      {started ? <div className="cfo-fact-value">{safe.cents === null ? 'Not known yet' : `${safe.cents > 0 ? 'Up to ' : ''}${formatDollars(safe.cents)}`}</div> : null}
      <p className="home-muted">{started ? partial.note : 'A starting budget is ready, worked out from your own history.'}</p>
      {move ? <p>{move.title}?</p> : null}
      <button type="button" className="link-btn" onClick={onBudget}>{!started ? 'Look at it' : proposals.length > 0 ? 'See the budget and a suggestion' : 'See the budget'}</button>
    </section>
  );
}

/** Only what is known. One line says what the rest waits for. */
function Facts({ cfo }: { cfo: CfoSnapshot }) {
  const { netWorth, flow, runway, places } = cfo;
  const facts = [
    netWorth.cents !== null ? { label: 'Net worth', value: formatDollars(netWorth.cents), note: `All ${places.length} places counted` } : null,
    flow.savingsRate !== null ? { label: 'You keep', value: `${Math.round(flow.savingsRate * 100)}%`, note: 'of income, before one-off costs' } : null,
    runway.months !== null ? { label: 'Runway', value: `${runway.months.toFixed(1)} mo`, note: 'of everyday spending held in cash' } : null,
  ].filter((fact) => fact !== null);
  const waiting = ['Net worth', 'savings rate', 'runway'].filter((_, i) => [netWorth.cents, flow.savingsRate, runway.months][i] === null);
  const current = places.filter((place) => place.status === 'current').length;
  return (
    <section data-testid="home-facts">
      {facts.length > 0 ? (
        <div className="cfo-facts">
          {facts.map((fact) => (
            <div className="cfo-fact" key={fact.label}>
              <div className="kicker">{fact.label}</div>
              <div className="cfo-fact-value">{fact.value}</div>
              <p className="home-muted">{fact.note}</p>
            </div>
          ))}
        </div>
      ) : null}
      {waiting.length > 0 && places.length > 0 ? (
        <p className="home-muted" data-testid="home-waiting">
          {upper(join(waiting))} {waiting.length === 1 ? 'waits' : 'wait'} for up-to-date places: {current} of {places.length} so far.
        </p>
      ) : null}
    </section>
  );
}

function join(words: string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}
function upper(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** When this device was last here. Kept on the device only. */
function readLastVisit(): number | null {
  try {
    const { at, before } = JSON.parse(localStorage.getItem(LAST_VISIT) ?? '{}') as { at?: number; before?: number };
    const now = Date.now();
    const previous = at && now - at < SAME_VISIT_MS ? before ?? null : at ?? null;
    localStorage.setItem(LAST_VISIT, JSON.stringify({ at: now, before: previous ?? undefined }));
    return previous;
  } catch {
    return null;
  }
}
