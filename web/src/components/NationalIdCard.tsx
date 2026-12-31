import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../lib/api';
import { useToast } from '../app/ToastProvider';

interface IdState {
  status: 'none' | 'pending' | 'approved' | 'rejected';
  submittedAt: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
  imageDeleted: boolean;
}

const COPY: Record<IdState['status'], { title: string; body: string }> = {
  none: {
    title: 'Not sent yet',
    body: 'Only needed for tournaments with prizes. Free chess, rated games, puzzles and bot practice never ask for this.',
  },
  pending: {
    title: 'Waiting for review',
    body: 'A person reads the document and deletes the image as soon as they decide.',
  },
  approved: {
    title: 'Verified',
    body: 'You can enter tournaments with prizes. The document image has been deleted; only a comparison hash remains.',
  },
  rejected: {
    title: 'Not accepted',
    body: 'Send a clearer photograph of the front of the document, or contact support if you think this is wrong.',
  },
};

/**
 * Upload the document that money tournaments require.
 *
 * The image is read locally, sent once over the authenticated session, and
 * deleted on decision. The ID number is hashed on the server and never stored.
 */
export function NationalIdCard() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [idNumber, setIdNumber] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);

  const state = useQuery({ queryKey: ['national-id'], queryFn: () => api<IdState>('/national-id') });
  const status = state.data?.status ?? 'none';
  const copy = COPY[status];

  const submit = async () => {
    if (!file || idNumber.trim().length < 4) { toast.error('Add the document image and its number'); return; }
    setBusy(true);
    try {
      const image = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(new Error('The image could not be read'));
        reader.readAsDataURL(file);
      });
      await api('/national-id', { method: 'POST', body: { image, idNumber: idNumber.trim() } });
      toast.success('Document sent for review', 'You will be notified when a decision is made.');
      setFile(null);
      setIdNumber('');
      void queryClient.invalidateQueries({ queryKey: ['national-id'] });
    } catch (error) {
      toast.error('Could not send the document', errorMessage(error));
    } finally { setBusy(false); }
  };

  return (
    <section className="card" id="national-id" data-testid="national-id-card">
      <div className="card-header">
        <h2 className="card-title">National ID verification</h2>
        <span className={`pill${status === 'approved' ? ' pill-teal' : status === 'rejected' ? ' pill-warn' : ''}`}>{copy.title}</span>
      </div>
      <p className="small muted">{copy.body}</p>
      {status === 'rejected' && state.data?.rejectionReason && (
        <div className="alert alert-warn small">{state.data.rejectionReason}</div>
      )}
      {status !== 'approved' && status !== 'pending' && (
        <div className="stack">
          <label className="field"><span className="field-label">National ID number</span>
            <input className="input" value={idNumber} onChange={(e) => setIdNumber(e.target.value)} autoComplete="off" />
            <span className="tiny muted">Sent once, hashed on the server, never stored in readable form.</span></label>
          <label className="field"><span className="field-label">Photograph of the document</span>
            <input className="input" type="file" accept="image/jpeg,image/png,image/webp"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            <span className="tiny muted">JPEG, PNG or WebP, up to 4 MB. The image is deleted when a decision is made.</span></label>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void submit()}>
            {busy ? 'Sending…' : 'Send for review'}
          </button>
        </div>
      )}
      {status === 'pending' && state.data?.submittedAt && (
        <p className="tiny muted">Sent {new Date(state.data.submittedAt).toLocaleString()}.</p>
      )}
    </section>
  );
}
