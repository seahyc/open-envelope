import { useState, useEffect } from 'react';
import { api } from '../api';
import type { StatementPeriod } from '../../shared/types';

interface Account {
  id: string;
  name: string;
}

export function ReconcileView() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [periods, setPeriods] = useState<StatementPeriod[]>([]);

  useEffect(() => {
    loadAccounts();
  }, []);

  useEffect(() => {
    if (selectedAccountId) {
      loadPeriods(selectedAccountId);
    }
  }, [selectedAccountId]);

  async function loadAccounts() {
    const data = await api<Account[]>('/api/accounts');
    setAccounts(data);
  }

  async function loadPeriods(accountId: string) {
    const data = await api<StatementPeriod[]>(`/api/reconcile/${accountId}/periods`);
    setPeriods(data);
  }

  function formatAmount(cents: number): string {
    const dollars = Math.abs(cents) / 100;
    return `${cents < 0 ? '-' : ''}$${dollars.toFixed(2)}`;
  }

  function formatDate(timestamp: number): string {
    return new Date(timestamp).toLocaleDateString('en-SG', {
      timeZone: 'Asia/Singapore',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }

  return (
    <div>
      <div className="card">
        <h2>Reconcile</h2>
        <p style={{ color: 'var(--color-text-dim)', marginBottom: '1.5rem' }}>
          Each statement's opening balance plus its lines must equal its closing balance. One that does not is left out of every figure.
        </p>

        <div style={{ marginBottom: '1.5rem' }}>
          <label style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.875rem' }}>
            Select Account
          </label>
          <select
            className="input"
            value={selectedAccountId}
            onChange={(e) => setSelectedAccountId(e.target.value)}
          >
            <option value="">Choose an account...</option>
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </select>
        </div>

        {selectedAccountId && (
          <>
            <div style={{ marginBottom: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3>Statement Periods</h3>
            </div>

            {periods.length === 0 ? (
              <div className="empty-state">
                <p>No statement periods yet. Import a statement to see it checked here.</p>
              </div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Period</th>
                    <th>Opening</th>
                    <th>Closing</th>
                    <th>Status</th>
                    <th>Discrepancy</th>
                  </tr>
                </thead>
                <tbody>
                  {periods.map((period) => (
                    <tr key={period.id}>
                      <td>
                        {formatDate(period.startDate)} - {formatDate(period.endDate)}
                      </td>
                      <td>{formatAmount(period.openingBalanceCents)}</td>
                      <td>{formatAmount(period.closingBalanceCents)}</td>
                      <td>
                        {period.status === 'unbalanced' ? (
                          <span className="badge badge-pending">Does not add up</span>
                        ) : period.reconciledAt ? (
                          <span className="badge badge-reconciled">Adds up</span>
                        ) : (
                          <span className="badge badge-pending">Pending</span>
                        )}
                      </td>
                      <td>
                        {period.discrepancyCents ? (
                          <span style={{ color: 'var(--color-danger)', fontWeight: '600' }}>
                            {formatAmount(period.discrepancyCents)}
                          </span>
                        ) : period.reconciledAt ? (
                          <span style={{ color: 'var(--color-success)' }}>Match</span>
                        ) : (
                          '-'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>
    </div>
  );
}
