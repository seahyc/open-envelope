import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { api, ApiClientError } from '../api';
import { AddPlace, BalanceEntry, KIND_LABEL, KIND_ORDER, PlaceRow } from '../components/Places';
import { formatMonth, formatShortDate } from '../format';
import type { Route } from '../routes';
import type { CfoPlace, CfoSnapshot } from '../../server/services/cfo-service';
import type { ImportResult } from '../../shared/types';

const ACCEPT = '.csv,.ofx,.qfx,.pdf,.eml,.txt';
const MORE: Array<{ id: Route; label: string; note: string }> = [
  { id: 'connections', label: 'Connections', note: 'Mail, calendar and phone feeds' },
  { id: 'household', label: 'Household', note: 'Who is in it and what they see' },
  { id: 'reconcile', label: 'Statement check', note: 'Opening plus lines equals closing' },
];
const STATE_LABEL = { have: 'in', missing: 'missing', unbalanced: 'doesn’t add up' } as const;

export function AddFixView({ entering, onEntered, go }: { entering: boolean; onEntered: () => void; go: (route: Route) => void }) {
  const [cfo, setCfo] = useState<CfoSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [balances, setBalances] = useState(entering);
  const [alerts, setAlerts] = useState(0);

  const load = useCallback(async () => {
    try {
      setCfo(await api<CfoSnapshot>('/api/cfo'));
      setError(null);
    } catch (err) {
      if (err instanceof ApiClientError && err.kind === 'session') return;
      setError(err instanceof Error ? err.message : 'Could not load your places.');
    }
  }, []);
  useEffect(() => {
    void load();
    onEntered();
    api<{ items: Array<{ reason: string }> }>('/api/review')
      .then(({ items }) => setAlerts(items.filter((item) => item.reason !== 'low_confidence_category').length))
      .catch(() => undefined);
  }, [load, onEntered]);

  if (error) return <div className="error-card" role="alert">✕ {error} <button type="button" className="btn btn-secondary" onClick={() => void load()}>Try again</button></div>;
  if (!cfo) return null;
  const fed = cfo.places.filter((place) => place.source === 'statements');
  const toEnter = cfo.places.filter((place) => place.source === 'entered' && place.status !== 'current').length;
  const current = cfo.places.filter((place) => place.status === 'current').length;

  return (
    <div className="cfo" data-testid="add-shell">
      {balances ? <BalanceEntry cfo={cfo} onCfo={setCfo} onClose={() => setBalances(false)} /> : null}
      <header>
        <h1>Add or fix</h1>
        <p className="home-muted">{current} of {cfo.places.length} places up to date</p>
        <progress className="pixel-progress" max={Math.max(1, cfo.places.length)} value={current} aria-label="Places up to date" />
      </header>

      <Statements onDone={load} />

      {fed.length > 0 ? (
        <section data-testid="statement-months">
          <h2>Statements by month</h2>
          <div className="strips">
            {fed.map((place) => <MonthStrip key={place.id} name={place.name} months={place.months} />)}
            {cfo.folder.payslips.length > 0 ? <MonthStrip name="Payslips" months={cfo.folder.payslips} /> : null}
          </div>
          <p className="strip-key home-muted"><i className="have" /> In <i className="missing" /> Missing <i className="unbalanced" /> Doesn’t add up</p>
          <Folder folder={cfo.folder} />
        </section>
      ) : null}

      <section className="cfo-places" data-testid="home-places">
        <h2>Balances</h2>
        {toEnter > 1 ? <button type="button" className="btn" onClick={() => setBalances(true)}>Enter {toEnter} balances</button> : null}
        {cfo.places.length === 0 ? <p className="home-muted">Nothing listed yet. Add a statement or a place.</p> : null}
        {KIND_ORDER.map((kind) => {
          const rows = cfo.places.filter((place) => place.kind === kind);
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
                    onSaved={(next) => { setCfo(next); setOpen(null); }}
                  />
                ))}
              </ul>
            </div>
          );
        })}
        {cfo.netWorth.unlisted.map((line) => <p key={line} className="cfo-warn">△ Nothing is listed for {line}.</p>)}
        <AddPlace onAdded={(id) => { void load().then(() => setOpen(id)); }} />
      </section>

      <section>
        <h2>More</h2>
        <ul className="plain-list">
          {alerts > 0 ? <li><ToolRow label={`${alerts} alerts to check`} note="They don’t match an account you’ve listed" onClick={() => go('review')} /></li> : null}
          {MORE.map((tool) => <li key={tool.id}><ToolRow label={tool.label} note={tool.note} onClick={() => go(tool.id)} /></li>)}
        </ul>
      </section>
    </div>
  );
}

function ToolRow({ label, note, onClick }: { label: string; note: string; onClick: () => void }) {
  return (
    <button type="button" className="home-row cfo-row" onClick={onClick}>
      <span className="home-row-main"><span>{label}</span><span className="home-muted">{note}</span></span>
      <span aria-hidden="true">→</span>
    </button>
  );
}

const HELD_REASON: Record<string, string> = {
  unreadable: 'We can’t read this kind of file yet',
  locked: 'Locked with a password',
  conflict: 'It contradicts a statement you already have',
  unbalanced: 'Its lines don’t add up to its closing balance',
  'no-account': 'It’s for an account you haven’t listed',
};
const FOLDER_LATE_DAYS = 7;

function Folder({ folder }: { folder: CfoSnapshot['folder'] }) {
  if (folder.checkedAt === null) return null;
  const late = Date.now() - folder.checkedAt > FOLDER_LATE_DAYS * 86_400_000;
  return (
    <>
      <p className={late ? 'cfo-warn' : 'home-muted'}>{late ? '△ ' : ''}Statement folder last checked {formatShortDate(folder.checkedAt)}.</p>
      {folder.held.length > 0 ? (
        <details className="cfo-how">
          <summary>{folder.held.length} file{folder.held.length === 1 ? '' : 's'} in the folder not added</summary>
          <ul>{folder.held.map((file) => <li key={file.name}>{file.name}: {HELD_REASON[file.reason] ?? 'It could not be read'}.</li>)}</ul>
        </details>
      ) : null}
    </>
  );
}

function MonthStrip({ name, months }: { name: string; months: CfoPlace['months'] }) {
  return (
    <div className="month-strip">
      <span>{name}</span>
      <ol>
        {months.map(({ month, state }) => (
          <li key={month} className={state} title={`${formatMonth(month)}: ${STATE_LABEL[state]}`}>
            <span aria-hidden="true">{formatMonth(month).slice(0, 1)}</span>
            <span className="sr-only">{formatMonth(month)} {STATE_LABEL[state]}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

interface FileResult { name: string; ok: boolean; message: string }

function Statements({ onDone }: { onDone: () => Promise<void> }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<FileResult[]>([]);
  const [over, setOver] = useState(false);

  async function send(files: File[]) {
    if (busy || files.length === 0) return;
    setResults([]);
    for (const [i, file] of files.entries()) {
      setBusy(`Reading ${i + 1} of ${files.length}`);
      const body = new FormData();
      body.append('file', file);
      const result = await api<ImportResult>('/api/import', { method: 'POST', body })
        .then((done) => explain(file.name, done))
        .catch((err: unknown) => ({ name: file.name, ok: false, message: err instanceof ApiClientError && err.kind === 'offline' ? 'You’re offline. Try again when you’re back.' : 'Not added. Try again.' }));
      setResults((current) => [...current, result]);
    }
    setBusy(null);
    if (input.current) input.current.value = '';
    await onDone();
  }
  function drop(event: DragEvent) {
    event.preventDefault();
    setOver(false);
    void send([...event.dataTransfer.files]);
  }

  return (
    <section
      className={`drop ${over ? 'is-over' : ''}`}
      data-testid="drop"
      onDragOver={(event) => { event.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
    >
      <h2>Add statements</h2>
      <p className="home-muted">PDF, CSV or OFX, as many as you like. A statement you’ve already added is never counted twice.</p>
      <input ref={input} id="statement-files" type="file" multiple accept={ACCEPT} className="sr-only" disabled={busy !== null} onChange={(event) => void send([...(event.target.files ?? [])])} />
      <label htmlFor="statement-files" className={`btn ${busy ? 'is-busy' : ''}`}>{busy ?? 'Choose files'}</label>
      {results.length > 0 ? (
        <ul className="plain-list drop-results" aria-live="polite">
          {results.map((result, i) => (
            <li key={`${result.name}-${i}`}><strong>{result.ok ? '✓' : '△'} {result.name}</strong><span className="home-muted">{result.message}</span></li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function explain(name: string, result: ImportResult): FileResult {
  const payments = (n: number) => `${n} payment${n === 1 ? '' : 's'}`;
  switch (result.outcome) {
    case 'already-had': return { name, ok: true, message: 'You already have this one. Nothing changed.' };
    case 'locked': return { name, ok: false, message: 'Locked with a password. Open it, save a copy without the password, and add that.' };
    case 'conflict': return { name, ok: false, message: result.errors.find((line) => line.startsWith('A different')) ?? 'It contradicts a statement you already have, so it was not added.' };
    case 'unbalanced': return { name, ok: false, message: 'The figures in it don’t add up, so nothing was added.' };
    case 'added': if (result.adapterName === 'payslip') return { name, ok: true, message: 'Payslip added.' };
      if (result.adapterName === 'cpf-history') return { name, ok: true, message: 'CPF balance updated.' };
      return result.errors.length > 0
      ? { name, ok: false, message: `Added ${payments(result.observationsCreated)}, but ${result.errors[0]}.` }
      : { name, ok: true, message: `Added ${payments(result.observationsCreated)}.` };
    default: return { name, ok: false, message: 'We can’t read this kind of file yet. Nothing was added.' };
  }
}
