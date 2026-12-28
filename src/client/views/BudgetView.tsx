import { useEffect, useState, type FormEvent } from 'react';
import { api, apiPost } from '../api';
import { formatDollars, formatMonth, percentInt } from '../format';
import type { BudgetLine, BudgetState, LineKind, Proposal } from '../../server/services/budget-service';

const KINDS: Array<{ kind: LineKind; title: string; note: string }> = [
  { kind: 'everyday', title: 'Day to day', note: 'What is safe to spend comes from these.' },
  { kind: 'bill', title: 'Bills', note: 'Kept back until they are paid.' },
  { kind: 'yearly', title: 'Set aside each month', note: 'For costs that come a few times a year.' },
];
/** Above this, sorting first gives a better split. */
const MUCH_UNSORTED = 0.1;

export function BudgetView({ onSort }: { onSort: () => void }) {
  const [budget, setBudget] = useState<BudgetState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(false);

  /** Runs a change and shows the budget it leaves. True when it worked. */
  const run = async (work: Promise<BudgetState>): Promise<boolean> => {
    try {
      setBudget(await work);
      setError(null);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Nothing was changed.');
      return false;
    }
  };
  useEffect(() => { void run(api<BudgetState>(`/api/budget${again ? '?again=1' : ''}`)); }, [again]);

  if (!budget) return error ? <div className="error-card" role="alert">✕ {error}</div> : null;
  const history = budget.proposals.find((proposal) => proposal.id === 'history');
  const start = async (amounts: Record<string, number>) => {
    if (await run(apiPost('/api/budget/start', { amounts }))) setAgain(false);
  };

  return (
    <div className="cfo budget" data-testid="budget-shell">
      <header>
        <h1>Budget</h1>
        <p className="home-muted">{formatMonth(budget.month)}</p>
      </header>
      {error ? <p className="cfo-warn" role="alert">{error}</p> : null}
      {history ? <Start proposal={history} running={budget.started} onAccept={start} onSort={onSort} onCancel={() => setAgain(false)} /> : null}
      {budget.waiting ? <p data-testid="budget-waiting">{budget.waiting}</p> : null}
      {budget.started && !again ? <Running budget={budget} run={run} onSort={onSort} onAgain={() => setAgain(true)} /> : null}
    </div>
  );
}

function Running({ budget, run, onSort, onAgain }: { budget: BudgetState; run: (work: Promise<BudgetState>) => Promise<boolean>; onSort: () => void; onAgain: () => void }) {
  const { safe, partial, totals, move, unsorted, oneOffs } = budget;
  // A month nobody has seen yet must not look like a month with no spending.
  const seen = partial.seenTo !== null;
  const sums: Array<[string, number]> = [['Planned', totals.plannedCents], ...(seen ? [['Spent', totals.spentCents], [totals.leftCents < 0 ? 'Over' : 'Left', Math.abs(totals.leftCents)]] as Array<[string, number]> : [])];
  return (
    <>
      <section data-testid="budget-safe">
        <div className="kicker">Safe to spend</div>
        <div className="cfo-big">{safe.cents === null ? 'Not known yet' : `${safe.cents > 0 ? 'Up to ' : ''}${formatDollars(safe.cents)}`}</div>
        {safe.cents ? <p className="home-muted">About {formatDollars(safe.perDayCents!)} a day for the {safe.daysLeft} {safe.daysLeft === 1 ? 'day' : 'days'} left.</p> : null}
        <p className="cfo-warn" data-testid="budget-partial">{partial.note}</p>
        <details className="cfo-how">
          <summary>What this number assumes</summary>
          <ul>{safe.assumes.map((line) => <li key={line}>{line}</li>)}</ul>
        </details>
      </section>

      {move ? (
        <section className="cfo-next" data-testid="budget-move">
          <div className="kicker">Over budget</div>
          <h2>{move.title}</h2>
          <p>{move.evidence}</p>
          <button type="button" className="btn" onClick={() => void run(apiPost('/api/budget/move', { fromId: move.fromId, toId: move.toId, cents: move.cents }))}>Move it</button>
        </section>
      ) : null}

      {budget.proposals.filter((proposal) => proposal.id !== 'history').map((proposal) => (
        <section className="cfo-next" key={proposal.id} data-testid="budget-idea">
          <div className="kicker">{proposal.from} suggests</div>
          <p>{proposal.reason}</p>
          <ul className="plain-list">
            {proposal.lines.map((line) => (
              <li className="home-row" key={line.name}>
                <span>{line.name}</span>
                <span className="amount">{formatDollars(line.wasCents ?? 0)} → {formatDollars(line.monthlyCents)}</span>
              </li>
            ))}
          </ul>
          <div className="cfo-form-actions">
            <button type="button" className="btn" onClick={() => void run(apiPost(`/api/budget/proposals/${proposal.id}/accept`, {}))}>Accept</button>
            <button type="button" className="btn btn-secondary" onClick={() => void run(apiPost(`/api/budget/proposals/${proposal.id}/dismiss`, {}))}>No thanks</button>
          </div>
        </section>
      ))}

      <dl className="budget-totals" data-testid="budget-totals">
        {sums.map(([label, cents]) => (
          <div key={label}><dt className="kicker">{label}</dt><dd>{formatDollars(cents)}</dd></div>
        ))}
      </dl>

      {KINDS.map(({ kind, title, note }) => {
        const lines = budget.lines.filter((line) => line.kind === kind);
        return lines.length === 0 ? null : (
          <section key={kind}>
            <h2>{title}</h2>
            <p className="home-muted">{note}</p>
            <ul className="plain-list">
              {lines.map((line) => (
                <Line key={line.id} line={line} seen={seen} onSave={(monthlyCents) => run(api(`/api/budget/lines/${line.id}`, {
                  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ monthlyCents }),
                }))} />
              ))}
            </ul>
          </section>
        );
      })}

      {unsorted.count > 0 ? (
        <p className="home-muted">
          “Everything else” holds {unsorted.count} {unsorted.count === 1 ? 'payment' : 'payments'} with no category yet ({formatDollars(unsorted.cents)}).{' '}
          <button type="button" className="link-btn" onClick={onSort}>Sort them</button>
        </p>
      ) : null}
      {oneOffs.length > 0 ? <OneOffs rows={oneOffs} title={`${oneOffs.length} large one-off ${oneOffs.length === 1 ? 'payment' : 'payments'} this month, not in the budget`} open /> : null}
      <button type="button" className="link-btn" onClick={onAgain}>Work out a new proposal from my history</button>
    </>
  );
}

function Line({ line, seen, onSave }: { line: BudgetLine; seen: boolean; onSave: (cents: number) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const of = line.yearCents ?? line.plannedCents;
  const used = of > 0 ? Math.min(1, Math.max(0, (of - line.leftCents) / of)) : line.leftCents < 0 ? 1 : 0;
  const shown = seen || line.yearCents !== null;
  const note = line.yearCents !== null
    ? `${formatDollars(line.plannedCents)} a month. ${formatDollars(line.yearCents - line.leftCents)} of ${formatDollars(line.yearCents)} used this year`
    : seen ? `${formatDollars(line.spentCents)} spent of ${formatDollars(line.plannedCents)}` : 'Nothing seen yet';
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const cents = toCents(text);
    if (cents !== null && await onSave(cents)) setEditing(false);
  };
  return (
    <li className="budget-line" data-testid={`budget-line-${line.name}`}>
      <button type="button" aria-expanded={editing} onClick={() => { setText(String(Math.round(line.plannedCents / 100))); setEditing(!editing); }}>
        <span>{line.name}</span>
        <span className={line.leftCents < 0 ? 'amount amount-over' : 'amount'}>{shown ? `${formatDollars(Math.abs(line.leftCents))} ${line.leftCents < 0 ? 'over' : 'left'}` : `${formatDollars(line.plannedCents)} planned`}</span>
        <span className="budget-bar" aria-hidden="true"><i className={line.leftCents < 0 ? 'over' : undefined} style={{ width: `${used * 100}%` }} /></span>
        <span className="home-muted">{note}</span>
        <span className="home-muted">Change</span>
      </button>
      {editing ? (
        <form className="cfo-form" onSubmit={(event) => void save(event)}>
          <label>Each month, from now on (S$)
            <input inputMode="decimal" value={text} onChange={(event) => setText(event.target.value)} autoFocus />
          </label>
          <div className="cfo-form-actions">
            <button type="submit" className="btn" disabled={toCents(text) === null}>Save</button>
            <button type="button" className="btn btn-secondary" onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </form>
      ) : null}
    </li>
  );
}

/** The proposal from history. Every amount can be changed before it is accepted. */
function Start({ proposal, running, onAccept, onSort, onCancel }: { proposal: Proposal; running: boolean; onAccept: (amounts: Record<string, number>) => void; onSort: () => void; onCancel: () => void }) {
  const basis = proposal.basis!;
  const [amounts, setAmounts] = useState(() => Object.fromEntries(proposal.lines.map((line) => [line.name, String(line.monthlyCents / 100)])));
  const cents = proposal.lines.map((line) => toCents(amounts[line.name] ?? ''));
  const ready = cents.every((value) => value !== null);
  const sum = cents.reduce<number>((acc, value) => acc + (value ?? 0), 0);
  return (
    <section data-testid="budget-proposal">
      <h2>{running ? 'A new proposal' : 'A starting budget'}</h2>
      <p>{proposal.reason} {running ? 'Your budget stays as it is until you accept this.' : 'Change any amount. Nothing is planned until you accept.'}</p>
      {basis.unsortedShare >= MUCH_UNSORTED ? (
        <p className="cfo-warn">
          {percentInt(basis.unsortedShare)} of that spending has no category yet, so it sits in “Everything else”. The total holds, but the split will change.{' '}
          <button type="button" className="link-btn" onClick={onSort}>Answer the questions in Activity first</button>
        </p>
      ) : null}
      {KINDS.map(({ kind, title }) => {
        const lines = proposal.lines.filter((line) => line.kind === kind);
        return lines.length === 0 ? null : (
          <div key={kind}>
            <h3 className="kicker">{title}</h3>
            <ul className="plain-list">
              {lines.map((line) => (
                <li className="budget-propose" key={line.name}>
                  <label htmlFor={`amount-${line.name}`}>{line.name}<span className="home-muted">{line.why}{line.wasCents === null ? '' : `. Now ${formatDollars(line.wasCents)}`}</span></label>
                  <span>S$ <input id={`amount-${line.name}`} inputMode="decimal" value={amounts[line.name] ?? ''} onChange={(event) => setAmounts({ ...amounts, [line.name]: event.target.value })} /></span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      <p className="budget-sum"><strong>{formatDollars(sum)} a month</strong></p>
      <p className="home-muted">
        You spent {formatDollars(basis.averageCents)} in an average month, before one-off costs.
        {basis.incomeCents ? ` This plan is ${percentInt(sum / basis.incomeCents)} of a usual month’s pay.` : ''}
      </p>
      {basis.oneOffs.length > 0 ? <OneOffs rows={basis.oneOffs} title={`${basis.oneOffs.length} one-off ${basis.oneOffs.length === 1 ? 'cost' : 'costs'} left out`} /> : null}
      <div className="cfo-form-actions">
        <button type="button" className="btn" disabled={!ready} onClick={() => onAccept(Object.fromEntries(proposal.lines.map((line, i) => [line.name, cents[i]!])))}>Use this budget</button>
        {running ? <button type="button" className="btn btn-secondary" onClick={onCancel}>Keep my budget</button> : null}
      </div>
    </section>
  );
}

function OneOffs({ rows, title, open }: { rows: BudgetState['oneOffs']; title: string; open?: boolean }) {
  return (
    <details className="cfo-how" open={open} data-testid="budget-oneoffs">
      <summary>{title}</summary>
      <ul className="plain-list">
        {rows.map((row, i) => (
          <li className="home-row" key={i}>
            <span className="home-row-main"><span>{row.name}</span><span className="home-muted">{formatMonth(row.month)}</span></span>
            <span className="amount">{row.cents < 0 ? '+' : ''}{formatDollars(Math.abs(row.cents))}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function toCents(text: string): number | null {
  const value = Number(text.replace(/[,\s]/g, ''));
  return text.trim() !== '' && Number.isFinite(value) && value >= 0 && value <= 1e7 ? Math.round(value * 100) : null;
}
