import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api';
import { spanOf } from '../cfo-display';
import { formatDollars, formatShortDate } from '../format';
import type { CfoPlace, CfoSnapshot } from '../../server/services/cfo-service';

export const KIND_LABEL: Record<CfoPlace['kind'], string> = {
  cash: 'Cash',
  card: 'Card',
  invested: 'Investments',
  retirement: 'Retirement',
  property: 'Property',
  debt: 'Loan or debt',
};
export const KIND_ORDER: Array<CfoPlace['kind']> = ['cash', 'card', 'invested', 'retirement', 'property', 'debt'];
export function PlaceRow({ place, open, onToggle, onSaved }: {
  place: CfoPlace;
  open: boolean;
  onToggle: () => void;
  onSaved: (next: CfoSnapshot) => void;
}) {
  const note = place.unreconciledMonths.length > 0
    ? `Statement for ${spanOf(place.unreconciledMonths)} does not add up, so it is left out`
    : place.missingMonths.length > 0 && place.asOf === null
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
      <span className="amount">{place.balanceCents === null ? (open ? '' : 'Enter') : formatDollars(place.balanceCents)}</span>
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
        <button type="submit" className="btn" disabled={busy}>Save balance</button>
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

export function BalanceEntry({ cfo, onCfo, onClose }: {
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
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(sgToday());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const lastId = useRef<string | null>(null);
  const current = queue[index] ?? null;

  useEffect(() => {
    if (!current || lastId.current === current.id) return;
    lastId.current = current.id;
    if (current.balanceCents !== null) {
      setAmount((current.balanceCents / 100).toFixed(2));
      setDate(current.asOf ? sgDateInput(current.asOf) : sgToday());
    } else {
      setAmount('');
      setDate(sgToday());
    }
    setProblem(null);
  }, [current]);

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
            <button type="button" className="btn" onClick={onClose}>Done</button>
          </div>
        ) : null}
        {queue.length > 0 && index < queue.length && current ? (
          <>
            <p className="help">One list. Every balance is saved when you press Next, so stopping loses nothing.</p>
            <ol className="balance-list">
              {queue.map((item, i) => {
                const active = i === index;
                const done = i < index;
                return (
                  <li key={item.id} className={`balance-item ${active ? 'active' : ''} ${done ? 'done' : ''}`.trim()} data-testid={`balance-row-${item.id}`}>
                    <div className="balance-head">
                      <span>{item.name}</span>
                      <span className="home-muted">{done ? 'Saved' : active ? `${index + 1} of ${queue.length}` : KIND_LABEL[item.kind]}</span>
                    </div>
                    {active ? (
                      <>
                        <form className="cfo-form" onSubmit={(event) => { event.preventDefault(); void saveBalance('balance'); }}>
                          <label>
                            {item.kind === 'debt' ? 'Amount owed, S$' : 'Balance, S$'}
                            <input
                              autoFocus
                              inputMode="decimal"
                              value={amount}
                              onChange={(event) => setAmount(event.target.value)}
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
                              onChange={(event) => setDate(event.target.value)}
                              data-testid="balance-date"
                            />
                          </label>
                          <div className="cfo-form-actions">
                            <button type="submit" className="btn" disabled={busy} data-testid="balance-next">Next</button>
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
              <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

export function AddPlace({ onAdded }: { onAdded: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState('invested');
  const [rate, setRate] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  if (!open) {
    return <button type="button" className="btn btn-secondary" onClick={() => setOpen(true)}>Add a place</button>;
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
      <div className="cfo-form-actions"><button type="submit" className="btn">Add place</button></div>
    </form>
  );
}
