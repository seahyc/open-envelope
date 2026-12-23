import { useState } from 'react';
import { oneOffMonths, spanOf } from '../cfo-display';
import { formatDollars, formatMonth } from '../format';
import type { CfoSnapshot } from '../../server/services/cfo-service';

const CHART_H = 120;

export function MonthChart({ flow }: { flow: CfoSnapshot['flow'] }) {
  const months = flow.months.slice(-6);
  const oneOffs = oneOffMonths(flow);
  const [picked, setPicked] = useState<string | null>(null);
  if (months.length === 0) return null;
  const shown = months.find((m) => m.month === picked) ?? months[months.length - 1]!;
  const max = Math.max(1, ...months.flatMap((m) => [m.inCents, m.outCents]));
  const height = (cents: number) => Math.max(cents > 0 ? 2 : 0, Math.round((cents / max) * CHART_H));
  const anyOneOff = months.some((m) => oneOffs.has(m.month));
  const notSorted = [
    flow.unsortedShare !== null && flow.unsortedShare >= 0.05 ? `${Math.round(flow.unsortedShare * 100)}% of spending` : null,
    flow.unsortedInCents > 0 ? `${formatDollars(flow.unsortedInCents)} of deposits, which are not counted as income` : null,
  ].filter((part) => part !== null);
  return (
    <section className="cfo-months" data-testid="home-months">
      <h2>In and out</h2>
      <p className="home-muted">{flow.accounts.join(', ')} only, months proved by statements.</p>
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
      {notSorted.length > 0 ? <p className="home-muted">Not sorted yet, {spanOf(flow.basis)}: {notSorted.join(', and ')}.</p> : null}
    </section>
  );
}

