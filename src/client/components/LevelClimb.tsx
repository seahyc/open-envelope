import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { spanOf } from '../cfo-display';
import { formatDollars } from '../format';
import { Penny } from './Penny';
import type { CfoSnapshot } from '../../server/services/cfo-service';
import type { Bucket, Level, Luxury, Plan, PlanSettings } from '../../server/services/levels';

const BUCKET_LABEL: Record<Bucket, string> = {
  essential: 'Essential',
  split: 'Half and half',
  comfort: 'Comfort',
  lifestyle: 'Lifestyle',
  'left-out': 'Leave out',
};
const RATES = [0.03, 0.035, 0.04, 0.045, 0.05, 0.06];
const SOURCE_URL = 'https://www.google.com/books/edition/_/y8nNCwAAQBAJ?gbpv=1&bsq=financial%20vitality';

/** S$1.25m, S$480k: the size of the money, not the cents. */
export function shortDollars(cents: number): string {
  const dollars = cents / 100;
  if (dollars >= 999_500) return `S$${(dollars / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}m`;
  if (dollars >= 10_000) return `S$${Math.round(dollars / 1_000)}k`;
  return formatDollars(cents);
}

export function headline(plan: Plan): string {
  const named = (id: string | null) => plan.levels.find((level) => level.id === id)?.name;
  if (plan.months.length === 0) return 'Five levels to climb';
  if (plan.current) return `You’ve reached ${named(plan.current)}`;
  if (plan.fundsCents !== null) return `Climbing to ${named(plan.next)}`;
  return `${named('security')} costs about ${shortDollars(plan.levels[0]!.yearlyCents!)} a year`;
}

export function LevelClimb({ cfo, onCfo }: { cfo: CfoSnapshot; onCfo: (next: CfoSnapshot) => void }) {
  const { plan } = cfo;
  const [open, setOpen] = useState<Level['id'] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const known = plan.fundsCents !== null;
  const most = Math.max(1, ...plan.levels.map((level) => level.yearlyCents ?? 0));
  const next = plan.levels.find((level) => level.id === plan.next);

  async function save(changes: Partial<PlanSettings>) {
    setProblem(null);
    try {
      onCfo(await api<CfoSnapshot>('/api/cfo/plan', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes),
      }));
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'Not saved. Try again.');
    }
  }

  return (
    <section className="climb" data-testid="home-levels">
      <div className="kicker">Your five levels</div>
      <h1>{headline(plan)}</h1>
      {plan.months.length > 0 ? (
        <p className="home-muted">
          {plan.provisional.length > 0 ? <strong className="tag">Provisional</strong> : null}
          {known && next && plan.stillNeededCents !== null ? `${formatDollars(plan.stillNeededCents)} still needed for ${next.name}. ` : ''}
          Based on your spending, {spanOf(plan.months)}.
        </p>
      ) : (
        <p className="home-muted">Each level gets a price once one full month of statements is in.</p>
      )}

      <ol className="climb-steps" reversed>
        {[...plan.levels].reverse().map((level) => {
          const isOpen = open === level.id;
          const width = level.yearlyCents === null ? 100 : Math.max(8, Math.round((level.yearlyCents / most) * 100));
          return (
            <li key={level.id} className={`${level.id === plan.next && known ? 'is-next' : ''} ${level.progress === 1 ? 'is-done' : ''}`.trim()}>
              <button
                type="button"
                className="climb-step"
                aria-expanded={isOpen}
                onClick={() => setOpen(isOpen ? null : level.id)}
                data-testid={`level-${level.id}`}
              >
                <span className="climb-name">{level.progress === 1 ? '✓ ' : ''}{level.name}</span>
                <span className="climb-cost">{level.yearlyCents === null ? priceless(level, plan) : `${plan.provisional.length > 0 ? `about ${shortDollars(level.yearlyCents)}` : formatDollars(level.yearlyCents)} a year`}</span>
                {/* Every bar shares one scale, so the same money is the same length on each level. */}
                <span className={`climb-bar ${level.yearlyCents === null ? 'is-open-ended' : ''}`}>
                  <i style={{ width: `round(down, ${width}%, 16px)` }} />
                  {level.progress !== null ? <i className="is-mine" style={{ width: `round(down, ${width * level.progress}%, 16px)` }} /> : null}
                </span>
                {level.id === plan.next && known ? <span className="climb-penny" style={{ left: `max(0px, round(down, ${width * (level.progress ?? 0)}%, 16px) - 20px)` }}><Penny mood="fed" caption="You are here" /></span> : null}
              </button>
              {isOpen ? <LevelDetail level={level} plan={plan} onSave={save} /> : null}
            </li>
          );
        })}
      </ol>
      {!known ? (
        <p className="climb-foot">
          <Penny mood="asleep" caption="Penny is waiting" />
          <span>Penny starts climbing once {cfo.netWorth.complete ? 'the yearly costs are settled' : 'every balance is in'}.</span>
        </p>
      ) : null}
      {problem ? <p className="cfo-warn" role="alert">{problem}</p> : null}
      <HowItWorks plan={plan} onSave={save} />
    </section>
  );
}

function priceless(level: Level, plan: Plan): string {
  if (plan.months.length === 0) return '—';
  return level.id === 'freedom' ? 'Name 2 or 3 luxuries' : 'Name your dreams';
}

function LevelDetail({ level, plan, onSave }: { level: Level; plan: Plan; onSave: (changes: Partial<PlanSettings>) => Promise<void> }) {
  const rate = `${+(plan.settings.withdrawalRate * 100).toFixed(1)}%`;
  const wishes = level.id === 'freedom' || level.id === 'absolute';
  const shares: Partial<Record<Level['id'], Partial<Record<Bucket, number>>>> = {
    security: { essential: 1, split: 0.5 },
    vitality: { essential: 1, split: 0.75, comfort: 0.5 },
    independence: { essential: 1, split: 1, comfort: 1, lifestyle: 1 },
  };
  const share = shares[level.id];
  const rows = share ? plan.categories.filter((row) => (share[row.bucket] ?? 0) > 0) : [];
  return (
    <div className="climb-detail">
      <p>{level.covers}</p>
      {level.neededCents !== null ? (
        <p><strong>{plan.provisional.length > 0 ? `About ${shortDollars(level.neededCents)}` : formatDollars(level.neededCents)}</strong> in cash and investments would pay for this, taking out {rate} a year.</p>
      ) : null}
      {rows.length > 0 ? (
        <ul className="plain-list climb-costs">
          {rows.map((row) => (
            <li key={row.categoryId}>
              <span>{row.label}{share![row.bucket] !== 1 ? <span className="home-muted"> · {shareWord(share![row.bucket]!)}</span> : null}</span>
              <span className="amount">{formatDollars(row.yearlyCents * share![row.bucket]!)}</span>
            </li>
          ))}
          {level.id === 'independence' && plan.unsortedYearlyCents > 0 ? (
            <li><span>Not sorted yet</span><span className="amount">{formatDollars(plan.unsortedYearlyCents)}</span></li>
          ) : null}
        </ul>
      ) : null}
      {wishes ? <Wishes level={level.id as Luxury['level']} plan={plan} onSave={onSave} /> : null}
    </div>
  );
}

function shareWord(share: number): string {
  return share === 0.5 ? 'half' : 'three quarters';
}

function Wishes({ level, plan, onSave }: { level: Luxury['level']; plan: Plan; onSave: (changes: Partial<PlanSettings>) => Promise<void> }) {
  const [name, setName] = useState('');
  const [cost, setCost] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const mine = plan.settings.luxuries.filter((row) => row.level === level);
  async function add(event: FormEvent) {
    event.preventDefault();
    const dollars = Number(cost.replace(/[,\s$]/g, ''));
    if (!Number.isFinite(dollars) || dollars <= 0) return setProblem('Enter the yearly cost as a number, like 6000');
    setProblem(null);
    await onSave({ luxuries: [...plan.settings.luxuries, { name: name.trim(), yearlyCents: Math.round(dollars * 100), level }] });
    setName('');
    setCost('');
  }
  return (
    <>
      {mine.length > 0 ? (
        <ul className="plain-list climb-costs">
          {mine.map((row) => (
            <li key={`${row.name}-${row.yearlyCents}`}>
              <span>{row.name}</span>
              <span className="amount">{formatDollars(row.yearlyCents)}</span>
              <button type="button" className="link-btn" aria-label={`Remove ${row.name}`} onClick={() => void onSave({ luxuries: plan.settings.luxuries.filter((other) => other !== row) })}>Remove</button>
            </li>
          ))}
        </ul>
      ) : null}
      <form className="cfo-form" onSubmit={(event) => void add(event)}>
        <label>{level === 'freedom' ? 'Luxury' : 'Dream'}<input value={name} maxLength={60} required onChange={(e) => setName(e.target.value)} placeholder={level === 'freedom' ? 'Two trips a year' : 'A year off with family'} /></label>
        <label>Cost a year, S$<input value={cost} inputMode="decimal" required onChange={(e) => setCost(e.target.value)} /></label>
        {problem ? <p className="cfo-warn" role="alert">{problem}</p> : null}
        <div className="cfo-form-actions"><button type="submit" className="btn">Add {level === 'freedom' ? 'luxury' : 'dream'}</button></div>
      </form>
    </>
  );
}

function HowItWorks({ plan, onSave }: { plan: Plan; onSave: (changes: Partial<PlanSettings>) => Promise<void> }) {
  const { withdrawalRate, buckets } = plan.settings;
  const rates = RATES.includes(withdrawalRate) ? RATES : [...RATES, withdrawalRate].sort();
  return (
    <details className="cfo-how" data-testid="levels-how">
      <summary>Change what counts</summary>
      {plan.provisional.length > 0 ? (
        <>
          <h3>Why it’s provisional</h3>
          <ul>{plan.provisional.map((line) => <li key={line}>{line}</li>)}</ul>
        </>
      ) : null}
      <h3>Yearly withdrawal</h3>
      <label className="climb-rate">
        Take out
        <select value={withdrawalRate} onChange={(e) => void onSave({ withdrawalRate: Number(e.target.value) })}>
          {rates.map((rate) => <option key={rate} value={rate}>{+(rate * 100).toFixed(1)}%</option>)}
        </select>
        a year, so you need {+(1 / withdrawalRate).toFixed(1)} times the yearly cost.
      </label>
      {plan.categories.length > 0 ? (
        <>
          <h3>What each category is</h3>
          <ul className="plain-list climb-buckets">
            {plan.categories.map((row) => (
              <li key={row.categoryId}>
                <label>
                  <span>{row.label}</span>
                  <select value={row.bucket} onChange={(e) => void onSave({ buckets: { ...buckets, [row.categoryId]: e.target.value as Bucket } })}>
                    {(Object.keys(BUCKET_LABEL) as Bucket[]).map((bucket) => <option key={bucket} value={bucket}>{BUCKET_LABEL[bucket]}</option>)}
                  </select>
                </label>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <h3>From the book</h3>
      <p>
        The levels and what each one covers come from Tony Robbins, <em>MONEY Master the Game</em> (2014), “What’s the Price of Your Dreams?”.
        The book multiplies a year’s cost by 20, which is a 5% withdrawal. <a href={SOURCE_URL} target="_blank" rel="noopener noreferrer">Search the book</a>
      </p>
      <h3>Our own rules</h3>
      <ul>
        <li>Lifestyle counts from Independence up. You can move any category above.</li>
        <li>We start at 4%, which asks for more money than the book does.</li>
        <li>Phone, health and parents’ allowance count as essential. “Half and half” is half essential, half comfort; food starts there.</li>
        <li>Income tax is left out, because it falls when you stop working. One-off costs and home fit-out are left out too.</li>
        <li>Cash and investments count, less card balances. Your home, CPF and SRS (Supplementary Retirement Scheme) don’t, because they’re lived in or locked. Loan repayments are in the yearly cost.</li>
        <li>This is a planning view, not financial advice. It promises no returns.</li>
      </ul>
    </details>
  );
}
