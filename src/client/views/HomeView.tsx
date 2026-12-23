import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiClientError } from '../api';
import { formatDollars, formatMonth, formatShortDate } from '../format';
import { missingInputs, oneOffMonths } from '../cfo-display';
import type { BalanceSuggestion, CfoPlace, CfoSnapshot } from '../../server/services/cfo-service';

const KIND_LABEL: Record<CfoPlace['kind'], string> = {
  cash: 'Cash',
  card: 'Card',
  invested: 'Investments',
  retirement: 'Retirement',
  property: 'Property',
  debt: 'Loan or debt',
};
const KIND_ORDER: Array<CfoPlace['kind']> = ['cash', 'card', 'invested', 'retirement', 'property', 'debt'];
const CHART_H = 120;

interface HomeViewProps {
  onImport: () => void;
}

export function HomeView({ onImport }: HomeViewProps) {
  const [cfo, setCfo] = useState<CfoSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [entryOpen, setEntryOpen] = useState(false);
  const places = useRef<HTMLElement>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setCfo(await api<CfoSnapshot>('/api/cfo'));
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
          <button type="button" className="btn btn-secondary" onClick={() => void load()}>try again</button>
        </div>
      </div>
    );
  }
  if (!cfo) return slow ? <div className="skeleton" role="status">░░░░░░░░░░░░░░░░░░░░</div> : null;

  const { netWorth, flow, runway, freedom, stage, action } = cfo;
  const missing = missingInputs(cfo);
  const act = () => {
    if (action.kind === 'add-statements') return onImport();
    if (action.kind === 'enter-balances') return setEntryOpen(true);
    setOpen(action.placeIds[0] ?? null);
    places.current?.scrollIntoView({ block: 'start' });
  };
  const basis = flow.basis.length ? spanOf(flow.basis) : null;

  return (
    <div className="cfo" data-testid="home-shell">
      {entryOpen ? <BalanceEntry cfo={cfo} onCfo={setCfo} onClose={() => setEntryOpen(false)} /> : null}
      <section className="cfo-hero" data-testid="home-networth">
        <div className="kicker">{netWorth.complete ? 'Net worth' : 'Net worth, so far'}</div>
        <div className="cfo-big">{netWorth.cents === null ? 'Not known yet' : formatDollars(netWorth.cents)}</div>
        {cfo.places.length > 0 ? (
          <p className="home-muted">
            {netWorth.complete
              ? `All ${cfo.places.length} places counted`
              : `Partial: ${netWorth.countedPlaces} of ${cfo.places.length} places counted`}
            {netWorth.oldestAsOf ? `. Oldest balance ${formatShortDate(netWorth.oldestAsOf)}` : ''}
          </p>
        ) : null}
      </section>

      <section className="cfo-next" data-testid="home-next">
        <ol className="cfo-steps" aria-label={`Step ${stage.index + 1} of ${stage.of}: ${stage.label}`}>
          {Array.from({ length: stage.of }, (_, i) => (
            <li key={i} className={i < stage.index ? 'done' : i === stage.index ? 'now' : ''} />
          ))}
        </ol>
        <div className="kicker">Step {stage.index + 1} of {stage.of}: {stage.label}</div>
        <h2>{action.title}</h2>
        <p>{action.evidence}</p>
        {action.kind === 'add-statements' || action.kind === 'enter-balances' ? (
          <button type="button" className="btn" onClick={act} data-testid="home-act">
            {action.kind === 'add-statements' ? 'add statements' : 'enter balances'}
          </button>
        ) : null}
      </section>

      {missing.length > 0 ? (
        <section className="cfo-missing" data-testid="home-missing" aria-label="What is missing">
          <h2>What’s missing</h2>
          <ul>
            {missing.map((line) => <li key={line}>{line}</li>)}
          </ul>
        </section>
      ) : null}

      <section className="cfo-facts" data-testid="home-facts">
        <Fact
          label="You keep"
          value={flow.savingsRate === null ? null : `${Math.round(flow.savingsRate * 100)}%`}
          note={flow.savingsRate === null
            ? (missing.length > 0 ? 'Not enough complete input yet; see what’s missing above' : 'Needs a complete month with income')
            : `of income, ${basis}${flow.oneOffCents > 0 ? `, before ${formatDollars(flow.oneOffCents)} of one-off costs` : ''}`}
          warn={flow.savingsRate !== null && !flow.current ? 'Newer months incomplete' : null}
        />
        <Fact
          label="Runway"
          value={runway.months === null ? null : `${runway.months.toFixed(1)} mo`}
          note={runway.months === null ? 'Needs cash and spending' : 'of everyday spending held in cash'}
          warn={runway.months !== null && !runway.complete ? 'From older or partial data' : null}
        />
        <Fact
          label="Freedom"
          value={freedom.progress === null ? null : `${Math.floor(freedom.progress * 100)}%`}
          note={freedom.targetCents === null
            ? 'Needs a complete month'
            : `of ${formatDollars(freedom.targetCents)}${freedom.yearsLeft !== null ? `, about ${freedom.yearsLeft} years left` : ''}`}
          warn={freedom.progress !== null && !freedom.complete ? 'Some places not counted' : null}
        />
      </section>

      <MonthChart flow={flow} />

      <section className="cfo-places" ref={places} data-testid="home-places">
        <h2>Where your money is</h2>
        {cfo.places.length === 0 ? <p className="home-muted">Nothing listed yet. Add a place, or import a statement.</p> : null}
        {KIND_ORDER.map((kind) => {
          const rows = cfo.places.filter((p) => p.kind === kind);
          if (rows.length === 0) return null;
          return (
            <div key={kind}>
              <h3 className="kicker">{KIND_LABEL[kind]}</h3>
              <ul className="home-account-list">
                {rows.map((place) => (
                  <PlaceRow
                    key={place.id}
                    place={place}
                    open={open === place.id}
                    onToggle={() => setOpen(open === place.id ? null : place.id)}
                    onSaved={(next) => {
                      setCfo(next);
                      const after = next.action.kind === 'enter-balances' ? next.action.placeIds[0] : null;
                      setOpen(after ?? null);
                    }}
                  />
                ))}
              </ul>
            </div>
          );
        })}
        <AddPlace onAdded={(id) => { void load().then(() => setOpen(id)); }} />
      </section>

      <details className="cfo-how">
        <summary>How these are worked out</summary>
        <ul>
          <li>A month counts only when every cash account and card has a statement proving it.</li>
          <li>You keep = (income less spending) divided by income, over the last three complete months. Transfers and money invested are not spending.</li>
          <li>A payment above a fifth of a month’s income is a one-off cost unless the same payee is paid that much in three months. One-off costs are shown but kept out of the averages.</li>
          <li>Runway = cash less card balances, divided by average monthly spending.</li>
          {freedom.assumptions.map((line) => <li key={line}>{line}</li>)}
        </ul>
      </details>
    </div>
  );
}

function spanOf(months: string[]): string {
  const first = formatMonth(months[0]!);
  const last = formatMonth(months[months.length - 1]!);
  return first === last ? first : `${first} to ${last}`;
}

function Fact({ label, value, note, warn }: { label: string; value: string | null; note: string; warn: string | null }) {
  return (
    <div className="cfo-fact">
      <div className="kicker">{label}</div>
      <div className="cfo-fact-value">{value ?? '—'}</div>
      <p className="home-muted">{note}</p>
      {warn ? <p className="cfo-warn">△ {warn}</p> : null}
    </div>
  );
}

function MonthChart({ flow }: { flow: CfoSnapshot['flow'] }) {
  const months = flow.months.slice(-6);
  const oneOffs = oneOffMonths(flow);
  const [picked, setPicked] = useState<string | null>(null);
  if (months.length === 0) return null;
  const shown = months.find((m) => m.month === picked) ?? months[months.length - 1]!;
  const max = Math.max(1, ...months.flatMap((m) => [m.inCents, m.outCents]));
  const height = (cents: number) => Math.max(cents > 0 ? 2 : 0, Math.round((cents / max) * CHART_H));
  const anyOneOff = months.some((m) => oneOffs.has(m.month));
  return (
    <section className="cfo-months" data-testid="home-months">
      <h2>In and out</h2>
      <div className="cfo-legend">
        <span><i className="in" /> In {formatDollars(shown.inCents)}</span>
        <span><i className="out" /> Out {formatDollars(shown.outCents)}</span>
        {shown.oneOffCents > 0 ? <span className="home-muted">One-off {formatDollars(shown.oneOffCents)}, marked 1×, not averaged</span> : null}
        {anyOneOff ? <span><i className="oneoff-key">1×</i> one-off month</span> : null}
        <span className="home-muted">{formatMonth(shown.month)}</span>
      </div>
      <div className="cfo-bars">
        {months.map((m) => {
          const oneOff = oneOffs.has(m.month);
          return (
            <button
              key={m.month}
              type="button"
              className={`${m.month === shown.month ? 'active' : ''} ${oneOff ? 'one-off' : ''}`.trim()}
              onClick={() => setPicked(m.month)}
              onMouseEnter={() => setPicked(m.month)}
              onFocus={() => setPicked(m.month)}
              aria-label={`${formatMonth(m.month)}: in ${formatDollars(m.inCents)}, out ${formatDollars(m.outCents)}${oneOff ? `, one-off ${formatDollars(m.oneOffCents)}` : ''}`}
              data-one-off={oneOff ? 'true' : undefined}
            >
              <span className="pair" style={{ height: CHART_H }}>
                {oneOff ? <span className="oneoff-flag" aria-hidden="true">1×</span> : null}
                <i className="in" style={{ height: height(m.inCents) }} />
                <i className="out" style={{ height: height(m.outCents) }} />
              </span>
              <span className="tick">{formatMonth(m.month).split(' ')[0]}</span>
            </button>
          );
        })}
      </div>
      {flow.leavesOut.length > 0 ? <p className="home-muted">Leaves out spending from {flow.leavesOut.join(' and ')}, which have no statements here.</p> : null}
      {flow.unsortedShare !== null && flow.unsortedShare >= 0.05 ? (
        <p className="home-muted">{Math.round(flow.unsortedShare * 100)}% of recent spending has no category yet. It is counted as spending.</p>
      ) : null}
      {flow.unsortedInCents > 0 ? (
        <p className="home-muted">{formatDollars(flow.unsortedInCents)} came in with no category. It is not counted as income.</p>
      ) : null}
    </section>
  );
}

function PlaceRow({ place, open, onToggle, onSaved }: {
  place: CfoPlace;
  open: boolean;
  onToggle: () => void;
  onSaved: (next: CfoSnapshot) => void;
}) {
  const note = place.missingMonths.length > 0
    ? `Missing ${spanOf(place.missingMonths)}`
    : place.balanceCents === null
      ? place.lastNoticeAt ? `Statement ready ${formatShortDate(place.lastNoticeAt)}` : 'No balance yet'
      : `As of ${formatShortDate(place.asOf!)}${place.status === 'behind' ? ', getting old' : ''}`;
  const main = (
    <>
      <span className="home-row-main">
        <span>{place.name}</span>
        <span className={place.status === 'current' ? 'home-muted' : 'cfo-warn'}>{place.status === 'current' ? '' : '△ '}{note}</span>
      </span>
      <span className="amount">{place.balanceCents === null ? (open ? '' : 'enter') : formatDollars(place.balanceCents)}</span>
    </>
  );
  return (
    <li data-testid={`place-${place.id}`}>
      {place.source === 'entered'
        ? <button type="button" className="home-row cfo-row" aria-expanded={open} onClick={onToggle}>{main}</button>
        : <div className="home-row">{main}</div>}
      {open && place.source === 'entered' ? <BalanceForm place={place} onSaved={onSaved} /> : null}
    </li>
  );
}

function BalanceForm({ place, onSaved }: { place: CfoPlace; onSaved: (next: CfoSnapshot) => void }) {
  const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(today);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function send(path: string, body?: unknown) {
    setBusy(true);
    setProblem(null);
    try {
      onSaved(await api<CfoSnapshot>(`/api/cfo/places/${place.id}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      }));
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'Not saved. Try again.');
      setBusy(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    const value = Number(amount.replace(/[,\s$]/g, ''));
    if (!amount.trim() || !Number.isFinite(value)) {
      setProblem('Enter the balance as a number, like 1250.50');
      return;
    }
    void send('balance', { balanceCents: Math.round(value * 100), asOf: Date.parse(`${date}T12:00:00+08:00`) });
  }

  return (
    <form className="cfo-form" onSubmit={save}>
      <label>
        {place.kind === 'debt' ? 'Amount owed, S$' : 'Balance, S$'}
        <input autoFocus inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label>
        On
        <input type="date" value={date} max={today} required onChange={(e) => setDate(e.target.value)} />
      </label>
      {problem ? <p className="cfo-warn" role="alert">{problem}</p> : null}
      <div className="cfo-form-actions">
        <button type="submit" className="btn" disabled={busy}>save balance</button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void send('close')}>I don’t use this</button>
      </div>
    </form>
  );
}

interface EntryItem {
  id: string;
  name: string;
  kind: CfoPlace['kind'];
  balanceCents: number | null;
  asOf: number | null;
}

function sgToday(): string {
  return new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
}

function sgDateInput(timestamp: number): string {
  return new Date(timestamp + 8 * 3_600_000).toISOString().slice(0, 10);
}

function BalanceEntry({ cfo, onCfo, onClose }: {
  cfo: CfoSnapshot;
  onCfo: (next: CfoSnapshot) => void;
  onClose: () => void;
}) {
  const [queue] = useState<EntryItem[]>(() => {
    const places = cfo.places.filter((place) => place.source === 'entered'
      && (place.balanceCents === null || place.status === 'behind'));
    const order = cfo.action.kind === 'enter-balances' ? cfo.action.placeIds : [];
    const rank = (id: string) => {
      const i = order.indexOf(id);
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    return [...places]
      .sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name))
      .map((place) => ({ id: place.id, name: place.name, kind: place.kind, balanceCents: place.balanceCents, asOf: place.asOf }));
  });
  const [index, setIndex] = useState(0);
  const [suggestions, setSuggestions] = useState<Record<string, BalanceSuggestion>>({});
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(sgToday());
  const [found, setFound] = useState<BalanceSuggestion | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const touched = useRef(false);
  const lastId = useRef<string | null>(null);
  const current = queue[index] ?? null;

  useEffect(() => {
    let live = true;
    api<{ suggestions: BalanceSuggestion[] }>('/api/cfo/balance-suggestions')
      .then((result) => {
        if (live) setSuggestions(Object.fromEntries(result.suggestions.map((row) => [row.placeId, row])));
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!current || lastId.current === current.id) return;
    lastId.current = current.id;
    touched.current = false;
    const suggestion = suggestions[current.id];
    if (suggestion) {
      setAmount((suggestion.amountCents / 100).toFixed(2));
      setDate(sgDateInput(suggestion.asOf));
      setFound(suggestion);
    } else if (current.balanceCents !== null) {
      setFound(null);
      setAmount((current.balanceCents / 100).toFixed(2));
      setDate(current.asOf ? sgDateInput(current.asOf) : sgToday());
    } else {
      setFound(null);
      setAmount('');
      setDate(sgToday());
    }
    setProblem(null);
  }, [current, suggestions]);

  useEffect(() => {
    if (!current) return;
    const suggestion = suggestions[current.id];
    if (suggestion && !touched.current && lastId.current === current.id) {
      setAmount((suggestion.amountCents / 100).toFixed(2));
      setDate(sgDateInput(suggestion.asOf));
      setFound(suggestion);
    }
  }, [suggestions, current]);

  async function saveBalance(mode: 'balance' | 'close') {
    if (!current) return;
    setProblem(null);
    if (mode === 'balance') {
      const value = Number(amount.replace(/[,\s$]/g, ''));
      if (!amount.trim() || !Number.isFinite(value)) {
        setProblem('Enter the balance as a number, like 1250.50');
        return;
      }
      if (!date) {
        setProblem('Pick the date the balance is from.');
        return;
      }
      setBusy(true);
      try {
        const next = await api<CfoSnapshot>(`/api/cfo/places/${current.id}/balance`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ balanceCents: Math.round(value * 100), asOf: Date.parse(`${date}T12:00:00+08:00`) }),
        });
        onCfo(next);
        setIndex((i) => i + 1);
      } catch (err) {
        setProblem(err instanceof Error ? err.message : 'Not saved. Try again.');
      } finally {
        setBusy(false);
      }
      return;
    }
    setBusy(true);
    try {
      const next = await api<CfoSnapshot>(`/api/cfo/places/${current.id}/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      onCfo(next);
      setIndex((i) => i + 1);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'Not saved. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal balance-modal" role="dialog" aria-modal="true" aria-labelledby="balance-entry-title" data-testid="balance-entry">
        <h2 id="balance-entry-title">Enter balances</h2>
        {queue.length === 0 ? <p className="help">Every place has a balance.</p> : null}
        {queue.length > 0 && index >= queue.length ? (
          <div data-testid="balance-done">
            <p>All done. Each balance was saved as you went.</p>
            <button type="button" className="btn" onClick={onClose}>back to home</button>
          </div>
        ) : null}
        {queue.length > 0 && index < queue.length && current ? (
          <>
            <p className="help">One list. Every balance is saved when you press next, so stopping loses nothing.</p>
            <ol className="balance-list">
              {queue.map((item, i) => {
                const active = i === index;
                const done = i < index;
                return (
                  <li key={item.id} className={`balance-item ${active ? 'active' : ''} ${done ? 'done' : ''}`.trim()} data-testid={`balance-row-${item.id}`}>
                    <div className="balance-head">
                      <span>{item.name}</span>
                      <span className="home-muted">{done ? 'saved' : active ? `${index + 1} of ${queue.length}` : KIND_LABEL[item.kind]}</span>
                    </div>
                    {active ? (
                      <>
                        {found ? (
                          <p className="balance-found" data-testid="balance-found">{found.label} · {found.evidence}</p>
                        ) : null}
                        <form className="cfo-form" onSubmit={(event) => { event.preventDefault(); void saveBalance('balance'); }}>
                          <label>
                            {item.kind === 'debt' ? 'Amount owed, S$' : 'Balance, S$'}
                            <input
                              autoFocus
                              inputMode="decimal"
                              value={amount}
                              onChange={(event) => { touched.current = true; setAmount(event.target.value); }}
                              data-testid="balance-amount"
                            />
                          </label>
                          <label>
                            On
                            <input
                              type="date"
                              value={date}
                              max={sgToday()}
                              required
                              onChange={(event) => { touched.current = true; setDate(event.target.value); }}
                              data-testid="balance-date"
                            />
                          </label>
                          <div className="cfo-form-actions">
                            <button type="submit" className="btn" disabled={busy} data-testid="balance-next">next</button>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={busy}
                              onClick={() => void saveBalance('close')}
                              data-testid="balance-skip"
                            >
                              I don’t use this
                            </button>
                          </div>
                        </form>
                      </>
                    ) : null}
                  </li>
                );
              })}
            </ol>
            {problem ? <p className="cfo-warn" role="alert">{problem}</p> : null}
            <div className="cfo-form-actions">
              <button type="button" className="btn btn-secondary" onClick={onClose}>close</button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

function AddPlace({ onAdded }: { onAdded: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState('invested');
  const [rate, setRate] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  if (!open) {
    return <button type="button" className="btn btn-secondary" onClick={() => setOpen(true)}>add a place</button>;
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    setProblem(null);
    try {
      const { id } = await api<{ id: string }>('/api/cfo/places', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, kind, annualRatePercent: kind === 'debt' && rate ? Number(rate) : null }),
      });
      setOpen(false);
      setName('');
      onAdded(id);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'Not saved. Try again.');
    }
  }
  return (
    <form className="cfo-form" onSubmit={(event) => void save(event)}>
      <label>Name<input autoFocus value={name} maxLength={60} required onChange={(e) => setName(e.target.value)} /></label>
      <label>
        Type
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          {KIND_ORDER.filter((k) => k !== 'card').map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
        </select>
      </label>
      {kind === 'debt' ? <label>Interest, % a year<input inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} /></label> : null}
      {problem ? <p className="cfo-warn" role="alert">{problem}</p> : null}
      <div className="cfo-form-actions"><button type="submit" className="btn">add place</button></div>
    </form>
  );
}
