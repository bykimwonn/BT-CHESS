import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';

type AdminApi = <T,>(path: string, options?: { method?: string; body?: Record<string, unknown> }) => Promise<T>;

interface Props {
  adminApi: AdminApi;
  action: (path: string, body?: Record<string, unknown>) => Promise<unknown>;
  busy: boolean;
}

interface PendingIdentity {
  id: string;
  userId: string;
  username: string;
  submittedAt: string;
  mime: string | null;
}

/**
 * National ID review.
 *
 * The image is opened through a short-lived link, and approving or rejecting
 * deletes it. The stored hash — not the number — is what stops one document
 * opening two accounts.
 */
export function AdminIdentityReview({ adminApi, action, busy }: Props) {
  const [error, setError] = useState<string | null>(null);
  const queue = useQuery({
    queryKey: ['admin-id-verifications'],
    queryFn: () => adminApi<{ items: PendingIdentity[] }>('/admin/id-verifications'),
    refetchInterval: 30_000,
  });

  const open = async (id: string) => {
    setError(null);
    try {
      const link = await adminApi<{ url: string }>(`/admin/id-verifications/${id}/image`);
      if (link.url.startsWith('local:')) {
        setError(`Development storage: ${link.url.slice('local:'.length)}`);
      } else {
        window.open(link.url, '_blank', 'noopener,noreferrer');
      }
    } catch (bang) {
      setError(bang instanceof Error ? bang.message : String(bang));
    }
  };

  return (
    <section className="card" data-testid="admin-id-review">
      <div className="card-header">
        <div>
          <h2 className="card-title">National ID review</h2>
          <p className="card-subtitle">Only needed for tournaments with prizes. Documents are deleted the moment a decision is made.</p>
        </div>
        <span className="pill">{queue.data?.items.length ?? 0} waiting</span>
      </div>
      {error && <div className="alert alert-warn small">{error}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Player</th><th>Submitted</th><th>Document</th><th>Decision</th></tr></thead>
          <tbody>
            {queue.data?.items.map((row) => (
              <tr key={row.id}>
                <td>{row.username}</td>
                <td>{new Date(row.submittedAt).toLocaleString()}</td>
                <td><button className="btn btn-sm" onClick={() => void open(row.id)}>Open document</button></td>
                <td>
                  <div className="row-wrap">
                    <button className="btn btn-sm btn-primary" disabled={busy}
                      onClick={() => void action(`/admin/id-verifications/${row.id}/decision`, { decision: 'approve' })}>Approve</button>
                    <button className="btn btn-sm" disabled={busy}
                      onClick={() => void action(`/admin/id-verifications/${row.id}/decision`, { decision: 'reject' })}>Reject</button>
                  </div>
                </td>
              </tr>
            ))}
            {!queue.data?.items.length && <tr><td colSpan={4} className="small muted">Nothing waiting.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}
