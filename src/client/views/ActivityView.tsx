import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiClientError, apiPost } from '../api';
import { formatDollars, formatListDate, formatSgd, formatSignedSgd } from '../format';
import type { ActivityRow, Question, QuestionList } from '../../server/services/sorting-service';

interface Category { id: string; label: string; group: string }
interface Toast { message: string; undoId: string | null }
interface Detail {
  items: Array<{ title: string; qty: number; priceCents: number | null; url: string | null }>;
  context: string[];
}

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'unsorted', label: 'Not sorted' },
  { id: 'in', label: 'In' },
  { id: 'out', label: 'Out' },
];
const TOAST_MS = 10_000;

export function ActivityView({ onCount }: { onCount: (count: number) => void }) {
  const [list, setList] = useState<QuestionList | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [rows, setRows] = useState<ActivityRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const wanted = useRef('');

  const fail = (err: unknown) => {
    if (err instanceof ApiClientError && err.kind === 'session') return;
    setError(err instanceof Error ? err.message : 'Could not load your activity.');
  };

  const loadRows = useCallback(async (before: string | null = null) => {
    const query = new URLSearchParams({ q: search, filter, ...(before ? { before } : {}) }).toString();
    wanted.current = query;
    try {
      const page = await api<{ rows: ActivityRow[]; next: string | null }>(`/api/cfo/activity?${query}`);
      // A slower, older search must not replace a newer one.
      if (wanted.current !== query) return;
      setRows((current) => before ? [...current, ...page.rows] : page.rows);
      setNext(page.next);
      setLoaded(true);
      setError(null);
    } catch (err) {
      fail(err);
    }
  }, [search, filter]);

  const loadQuestions = useCallback(async () => {
    try {
      const questions = await api<QuestionList>('/api/cfo/questions');
      setList(questions);
      onCount(questions.questions.length);
    } catch (err) {
      fail(err);
    }
  }, [onCount]);

  useEffect(() => {
    void loadQuestions();
    api<Category[]>('/api/cfo/categories').then(setCategories).catch(() => undefined);
  }, [loadQuestions]);
  useEffect(() => {
    const wait = window.setTimeout(() => void loadRows(), search ? 250 : 0);
    return () => window.clearTimeout(wait);
  }, [loadRows, search]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  function show(next: Toast) {
    window.clearTimeout(timer.current);
    setToast(next);
    timer.current = window.setTimeout(() => setToast(null), TOAST_MS);
  }
  const refresh = () => Promise.all([loadQuestions(), loadRows()]);

  async function sort(ids: string[], categoryId: string, remember: boolean) {
    const label = categories.find((category) => category.id === categoryId)?.label ?? 'sorted';
    try {
      const { undoId, changed } = await apiPost<{ undoId: string; changed: number }>('/api/cfo/sort', { transactionIds: ids, categoryId, remember });
      show({ message: `${changed === 1 ? '1 payment' : `${changed} payments`} in ${label}`, undoId });
      await refresh();
    } catch (err) {
      show({ message: err instanceof Error ? err.message : 'Not saved. Try again.', undoId: null });
    }
  }
  async function later(key: string) {
    try {
      const questions = await apiPost<QuestionList>('/api/cfo/questions/later', { key });
      setList(questions);
      onCount(questions.questions.length);
    } catch (err) {
      show({ message: err instanceof Error ? err.message : 'Not saved. Try again.', undoId: null });
    }
  }
  async function askAgain() {
    try {
      const questions = await apiPost<QuestionList>('/api/cfo/questions/again', {});
      setList(questions);
      onCount(questions.questions.length);
    } catch (err) {
      fail(err);
    }
  }
  async function undo() {
    if (!toast?.undoId) return;
    try {
      await apiPost('/api/cfo/sort/undo', { undoId: toast.undoId });
      show({ message: 'Undone', undoId: null });
      await refresh();
    } catch (err) {
      show({ message: err instanceof Error ? err.message : 'Not undone. Try again.', undoId: null });
    }
  }

  const question = list?.questions[0] ?? null;
  const days: Array<{ day: string; rows: ActivityRow[] }> = [];
  for (const row of rows) {
    const day = formatListDate(row.timestamp);
    if (days[days.length - 1]?.day !== day) days.push({ day, rows: [] });
    days[days.length - 1]!.rows.push(row);
  }

  return (
    <div className="activity" data-testid="activity-shell">
      <h1>Activity</h1>
      {question && list ? (
        <QuestionCard key={question.key} question={question} list={list} categories={categories} onSort={sort} onLater={later} />
      ) : null}
      {list && !question && list.rest.payments > 0 ? (
        <p className="home-muted" data-testid="questions-done">
          Nothing to ask. {list.rest.payments} payments ({formatDollars(list.rest.totalCents)}) stay marked as not sorted.{' '}
          <button type="button" className="link-btn" onClick={() => void askAgain()}>Go through them</button>
        </p>
      ) : null}

      <div className="activity-tools">
        <input
          type="search"
          className="input"
          aria-label="Search activity"
          placeholder="Search payee, category or amount"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <div className="segments" role="group" aria-label="Show">
          {FILTERS.map((option) => (
            <button key={option.id} type="button" aria-pressed={filter === option.id} onClick={() => setFilter(option.id)}>{option.label}</button>
          ))}
        </div>
      </div>

      {error ? (
        <div className="error-card" role="alert">✕ {error} <button type="button" className="btn btn-secondary" onClick={() => void refresh()}>Try again</button></div>
      ) : null}
      {loaded && rows.length === 0 && !error ? (
        <p className="home-muted activity-empty">
          {search || filter !== 'all' ? 'Nothing matches. Try another word or show all.' : 'No payments yet. Add a statement and they’ll appear here.'}
        </p>
      ) : null}
      {days.map((group) => (
        <section key={group.day}>
          <h2 className="activity-day">{group.day}</h2>
          <ul className="plain-list">
            {group.rows.map((row) => <LedgerRow key={row.id} row={row} categories={categories} onSort={sort} />)}
          </ul>
        </section>
      ))}
      {next ? <button type="button" className="btn btn-secondary activity-more" onClick={() => void loadRows(next)}>Show older</button> : null}

      {toast ? (
        <div className="toast" role="status">
          <span>{toast.message}</span>
          {toast.undoId ? <button type="button" className="btn btn-secondary" onClick={() => void undo()}>Undo</button> : null}
        </div>
      ) : null}
    </div>
  );
}

function QuestionCard({ question, list, categories, onSort, onLater }: {
  question: Question;
  list: QuestionList;
  categories: Category[];
  onSort: (ids: string[], categoryId: string, remember: boolean) => Promise<void>;
  onLater: (key: string) => Promise<void>;
}) {
  const [picked, setPicked] = useState(() => new Set(question.payments.map((payment) => payment.id)));
  // What someone is paid for changes; what a shop sells does not.
  const [remember, setRemember] = useState(!question.person && question.count > 1);
  const [busy, setBusy] = useState(false);
  const incoming = question.totalCents > 0;
  const many = question.count > 1;
  const suggestion = question.suggestion;

  async function run(work: Promise<void>) {
    setBusy(true);
    await work;
    setBusy(false);
  }
  const choose = (categoryId: string) => categoryId && void run(onSort([...picked], categoryId, remember));

  return (
    <section className="ask" data-testid="question-card" aria-busy={busy}>
      <div className="ask-count">
        <span className="kicker">{list.questions.length} {list.questions.length === 1 ? 'question' : 'questions'}, biggest first</span>
        <span className="home-muted">They explain {Math.round(list.covers * 100)}% of what isn’t sorted</span>
      </div>
      <h2>{incoming ? `What was this money from ${question.payee}?` : `What did you pay ${question.payee} for?`}</h2>
      <div className="ask-amount">{formatSgd(Math.abs(question.totalCents))}{many ? <span className="home-muted"> across {question.count}</span> : null}</div>
      <ul className="plain-list ask-payments">
        {question.payments.map((payment) => (
          <li key={payment.id}>
            <label>
              {many ? (
                <input
                  type="checkbox"
                  checked={picked.has(payment.id)}
                  onChange={() => setPicked((current) => {
                    const after = new Set(current);
                    if (!after.delete(payment.id)) after.add(payment.id);
                    return after;
                  })}
                />
              ) : null}
              <span className="home-row-main">
                <span>{formatListDate(payment.timestamp)}{payment.note ? ` · “${payment.note}”` : ''}</span>
                <span className="home-muted">{payment.account}</span>
              </span>
              {many ? <span className="amount">{formatSgd(Math.abs(payment.amountCents))}</span> : null}
            </label>
          </li>
        ))}
      </ul>
      <div className="ask-choices" role="group" aria-label="Answer">
        {question.choices.map((choice) => (
          <button
            key={choice.id}
            type="button"
            className={`btn ${choice.id === suggestion?.categoryId ? '' : 'btn-secondary'}`}
            disabled={busy || picked.size === 0}
            onClick={() => choose(choice.id)}
          >
            {choice.label}
          </button>
        ))}
        <CategorySelect categories={categories} label="Something else" disabled={busy || picked.size === 0} onPick={choose} />
      </div>
      {suggestion ? <p className="home-muted">The dark button is our best match, from the {suggestion.why.replace(/^your /, '')}.</p> : null}
      <div className="ask-foot">
        <label><input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} /> Do the same next time</label>
        <button type="button" className="link-btn" disabled={busy} onClick={() => void run(onLater(question.key))}>Not sure</button>
      </div>
    </section>
  );
}

function CategorySelect({ categories, label, value = '', disabled, onPick }: {
  categories: Category[]; label: string; value?: string; disabled?: boolean; onPick: (id: string) => void;
}) {
  const groups = [...new Set(categories.map((category) => category.group))];
  return (
    <select className="category-select" aria-label={label} value={value} disabled={disabled} onChange={(event) => onPick(event.target.value)}>
      <option value="" disabled>{label}</option>
      {groups.map((group) => (
        <optgroup key={group} label={group}>
          {categories.filter((category) => category.group === group).map((category) => <option key={category.id} value={category.id}>{category.label}</option>)}
        </optgroup>
      ))}
    </select>
  );
}

function LedgerRow({ row, categories, onSort }: {
  row: ActivityRow; categories: Category[]; onSort: (ids: string[], categoryId: string, remember: boolean) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<Detail | null>(null);
  useEffect(() => {
    if (!open || detail) return;
    api<Detail>(`/api/cfo/activity/${row.id}`).then(setDetail).catch(() => undefined);
  }, [open, detail, row.id]);
  const label = row.ownTransfer ? 'Between your accounts' : row.category ?? 'Not sorted';
  return (
    <li>
      <button type="button" className="home-row cfo-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="home-row-main">
          <span>{row.payee}</span>
          <span className={row.category || row.ownTransfer ? 'home-muted' : 'cfo-warn'}>{label}{row.confirmed ? '' : ' · from an alert'}</span>
        </span>
        <span className={`amount ${row.ownTransfer ? 'is-quiet' : ''}`}>{formatSignedSgd(row.amountCents)}</span>
      </button>
      {open ? (
        <div className="row-detail">
          <p className="home-muted">{row.raw}</p>
          <p className="home-muted">{row.account}{row.confirmed ? '' : '. The next statement will confirm it.'}</p>
          {detail?.context.map((line) => <p key={line} className="home-muted">{line}</p>)}
          {detail && detail.items.length > 0 ? (
            <ul className="plain-list climb-costs">
              {detail.items.map((item, i) => (
                <li key={`${item.title}-${i}`}>
                  <span>{item.qty > 1 ? `${item.qty} × ` : ''}{item.url ? <a href={item.url} target="_blank" rel="noopener noreferrer">{item.title}</a> : item.title}</span>
                  <span className="amount">{item.priceCents === null ? '' : formatSgd(item.priceCents)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {row.ownTransfer ? null : (
            <CategorySelect categories={categories} label="Choose a category" value={row.categoryId ?? ''} onPick={(id) => void onSort([row.id], id, false)} />
          )}
        </div>
      ) : null}
    </li>
  );
}
