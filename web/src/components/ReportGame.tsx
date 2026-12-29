import { useEffect, useState } from 'react';
import type { FairPlayReportReason } from '@shared/contracts';
import { api, errorMessage } from '../lib/api';
import { useToast } from '../app/ToastProvider';
import { Modal } from './Modal';
import { Icon } from './Icon';

/**
 * A quiet way for a player to say "something was wrong with this game".
 *
 * It is deliberately small: three plain choices and an optional note. A report
 * opens a review for a human — it never sanctions anyone by itself, and the player
 * is told that much rather than being promised an outcome.
 */
const REASONS: Array<{ value: FairPlayReportReason; label: string; hint: string }> = [
  { value: 'engine-use', label: 'Suspected engine use', hint: 'The moves felt like a computer was choosing them.' },
  { value: 'abuse', label: 'Abusive behavior', hint: 'Chat, stalling or conduct.' },
  { value: 'other', label: 'Other', hint: 'Anything else an administrator should look at.' },
];

interface ReportState { participant: boolean; reported: boolean; reviewOpen: boolean }

export function ReportGame({ gameId, compact = false, assumeParticipant = false }: {
  gameId: string;
  compact?: boolean;
  /** Row actions know the viewer played; skip the lookup and post directly. */
  assumeParticipant?: boolean;
}) {
  const toast = useToast();
  const [state, setState] = useState<ReportState | null>(assumeParticipant ? { participant: true, reported: false, reviewOpen: false } : null);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<FairPlayReportReason>('engine-use');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (assumeParticipant) return;
    let cancelled = false;
    void api<ReportState>(`/games/${gameId}/report`)
      .then((next) => { if (!cancelled) setState(next); })
      .catch(() => { if (!cancelled) setState(null); });
    return () => { cancelled = true; };
  }, [gameId, assumeParticipant]);

  // Only the two players see this, and only until they have used it once.
  if (!state?.participant) return null;
  if (state.reported) {
    if (compact) return null;
    return <span className="tiny muted report-sent" data-testid="report-sent"><Icon name="check" size={13} /> Reported — an administrator will look at it.</span>;
  }

  const send = async () => {
    setBusy(true);
    try {
      await api(`/games/${gameId}/report`, { method: 'POST', body: { reason, note: note.trim() || undefined } });
      setState((current) => current ? { ...current, reported: true, reviewOpen: true } : current);
      setOpen(false);
      toast.success('Report sent', 'An administrator will review this game. Nothing changes automatically.');
    } catch (error) {
      toast.error('Could not send the report', errorMessage(error));
    } finally { setBusy(false); }
  };

  return (
    <>
      <button className={`btn btn-sm btn-ghost report-game${compact ? ' report-game-compact' : ''}`} onClick={() => setOpen(true)} data-testid="report-game">
        <Icon name="flag" size={14} /> Report
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title="Report this game" width={480} footer={<>
        <button className="btn" onClick={() => setOpen(false)}>Cancel</button>
        <button className="btn btn-primary" onClick={() => void send()} disabled={busy} data-testid="report-submit">
          {busy ? <span className="loading" /> : <Icon name="flag" size={15} />} Send report
        </button>
      </>}>
        <div className="stack">
          <p className="small soft" style={{ margin: 0 }}>
            A report opens a review for a human administrator. It does not change the result, the rating or anyone&apos;s balance on its own.
          </p>
          <div className="stack" role="radiogroup" aria-label="Reason for the report" style={{ gap: '.4rem' }}>
            {REASONS.map((option) => (
              <label className="check-row" key={option.value}>
                <input type="radio" name="report-reason" checked={reason === option.value}
                  onChange={() => setReason(option.value)} />
                <span className="small"><strong>{option.label}</strong> <span className="tiny muted">{option.hint}</span></span>
              </label>
            ))}
          </div>
          <label className="field">
            <span className="field-label">Anything else? (optional)</span>
            <textarea className="textarea" maxLength={500} value={note} onChange={(event) => setNote(event.target.value)}
              placeholder="A sentence is plenty." />
          </label>
        </div>
      </Modal>
    </>
  );
}
