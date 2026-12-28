import { useMemo, useState } from 'react';
import { startRegistration, type PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import { useQuery } from '@tanstack/react-query';
import { errorMessage, type ApiOptions } from '../lib/api';
import { useToast } from '../app/ToastProvider';
import { Icon } from './Icon';

/** A passkey as the server describes it — never the public key or counter. */
export interface AdminPasskey {
  id: string;
  label: string | null;
  fingerprint: string;
  createdAt: string;
  lastUsedAt: string | null;
  deviceType: string | null;
  backedUp: boolean;
}

type AdminCall = <T>(path: string, options?: ApiOptions) => Promise<T>;

interface PasskeyList { items: AdminPasskey[] }

const dateTime = (value: string | null | undefined): string => {
  if (!value) return '';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const day = (value: string | null | undefined): string => {
  if (!value) return '';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toLocaleDateString(undefined, { dateStyle: 'medium' });
};

export function deviceLabel(device: AdminPasskey): string {
  if (device.label) return device.label;
  if (device.deviceType === 'multiDevice') return `Synced passkey ····${device.fingerprint}`;
  if (device.deviceType === 'singleDevice') return `This-device passkey ····${device.fingerprint}`;
  return `Passkey ····${device.fingerprint}`;
}

/**
 * The browser owns most of the failure modes here, so its messages are
 * translated into the two states an administrator actually needs to act on:
 * the device is already enrolled, or the prompt was dismissed.
 */
export function passkeyMessage(error: unknown): { title: string; body: string; tone: 'info' | 'error' } {
  const name = String((error as { name?: string })?.name ?? '');
  const raw = `${name} ${errorMessage(error)}`;
  if (/previously registered|already registered|alreadyexists|invalidstate/i.test(raw)) {
    return {
      title: 'This device already has a passkey',
      body: 'Nothing else is needed — this device can approve administrator actions now. Register a different phone or computer, or remove this device first.',
      tone: 'info',
    };
  }
  if (/notallowed|timed out|not allowed|abort|cancel/i.test(raw)) {
    return {
      title: 'Device prompt was closed',
      body: 'Approve the fingerprint, face or PIN prompt on this device to finish. Nothing was changed.',
      tone: 'info',
    };
  }
  if (/security|https|not supported/i.test(raw)) {
    return {
      title: 'This browser cannot create a passkey here',
      body: 'Passkeys need a secure (https) page and a device with a screen lock. Try Chrome or Safari on the device itself.',
      tone: 'error',
    };
  }
  return { title: 'Could not register this device', body: errorMessage(error), tone: 'error' };
}

function DeviceRow({ device, adminApi, onChanged }: { device: AdminPasskey; adminApi: AdminCall; onChanged: () => void }) {
  const toast = useToast();
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState(device.label ?? '');
  const [removing, setRemoving] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const rename = async () => {
    if (!label.trim()) return;
    setBusy(true); setError('');
    try {
      await adminApi(`/admin/passkeys/${encodeURIComponent(device.id)}/label`, { method: 'POST', body: { label: label.trim() } });
      setRenaming(false); onChanged(); toast.success('Device renamed', `Approvals will show “${label.trim()}”.`);
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  };

  const remove = async () => {
    setBusy(true); setError('');
    try {
      const result = await adminApi<{ remaining: number }>(`/admin/passkeys/${encodeURIComponent(device.id)}/revoke`, { method: 'POST', body: { password } });
      setRemoving(false); setPassword(''); onChanged();
      toast.success('Device removed', result.remaining > 0
        ? `${result.remaining} device${result.remaining === 1 ? '' : 's'} can still approve actions.`
        : 'No device can approve sensitive actions until you register one.');
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  };

  return (
    <li className="admin-device" data-testid="passkey-row">
      <div className="admin-device-main">
        <span className="admin-device-icon" aria-hidden="true"><Icon name="lock" size={16} /></span>
        <div className="min-w-0">
          <div className="admin-device-name">
            <strong>{deviceLabel(device)}</strong>
            {device.backedUp ? <span className="pill pill-teal tiny">Synced</span> : <span className="pill pill-muted tiny">This device</span>}
          </div>
          <div className="admin-device-meta tiny muted">
            Added {day(device.createdAt)}
            {' · '}
            {device.lastUsedAt ? `Last used ${dateTime(device.lastUsedAt)}` : 'Not used yet'}
          </div>
        </div>
      </div>
      {!renaming && !removing && (
        <div className="admin-device-actions">
          <button className="btn btn-sm" onClick={() => { setRenaming(true); setLabel(device.label ?? ''); }}>Rename</button>
          <button className="btn btn-sm btn-ghost" onClick={() => setRemoving(true)}>Remove</button>
        </div>
      )}
      {renaming && (
        <div className="admin-device-form">
          <label className="field">
            <span className="field-label">Device name</span>
            <input className="input" maxLength={60} value={label} placeholder="e.g. Pixel 8 · Chrome" onChange={(event) => setLabel(event.target.value)} />
          </label>
          <div className="row">
            <button className="btn btn-sm btn-primary" disabled={busy || !label.trim()} onClick={() => void rename()}>Save name</button>
            <button className="btn btn-sm btn-ghost" onClick={() => { setRenaming(false); setError(''); }}>Cancel</button>
          </div>
        </div>
      )}
      {removing && (
        <div className="admin-device-form">
          <p className="tiny muted" style={{ margin: 0 }}>
            Removing this passkey stops it approving administrator actions. Confirm with your current password.
          </p>
          <label className="field">
            <span className="field-label">Current password</span>
            <input className="input" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
          </label>
          <div className="row">
            <button className="btn btn-sm btn-danger" disabled={busy || !password} onClick={() => void remove()}>Remove device</button>
            <button className="btn btn-sm btn-ghost" onClick={() => { setRemoving(false); setPassword(''); setError(''); }}>Cancel</button>
          </div>
        </div>
      )}
      {error && <p className="tiny negative" role="alert">{error}</p>}
    </li>
  );
}

/**
 * Device approval, in the two shapes the control room needs: a compact status
 * at the top of the page, and the full manager inside Settings. Once an
 * administrator is enrolled the password form stays out of the way — the
 * browser refuses a second passkey for the same device, so leaving the form
 * on screen only produces a confusing error.
 */
export function AdminDevicesCard({ adminApi, compact = false, onManage }: { adminApi: AdminCall; compact?: boolean; onManage?: () => void }) {
  const toast = useToast();
  const passkeys = useQuery({ queryKey: ['admin', 'passkeys'], queryFn: () => adminApi<PasskeyList>('/admin/passkeys') });
  const devices = useMemo(() => passkeys.data?.items ?? [], [passkeys.data]);
  const enrolled = devices.length > 0;
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ title: string; body: string; tone: 'info' | 'error' } | null>(null);
  const [adding, setAdding] = useState(false);

  const enrol = async () => {
    setBusy(true); setMessage(null);
    try {
      const optionsJSON = await adminApi<PublicKeyCredentialCreationOptionsJSON>('/admin/passkeys/register/options', { method: 'POST', body: { password } });
      const response = await startRegistration({ optionsJSON });
      await adminApi('/admin/passkeys/register/verify', { method: 'POST', body: { response } });
      setPassword(''); setAdding(false);
      await passkeys.refetch();
      toast.success('Device approval is on', 'Sensitive administrator actions now ask for this device.');
    } catch (caught) {
      const info = passkeyMessage(caught);
      setMessage(info);
      // The device may already be enrolled even though this attempt failed.
      if (info.tone === 'info') { setPassword(''); setAdding(false); await passkeys.refetch().catch(() => undefined); }
    } finally { setBusy(false); }
  };

  const showForm = !enrolled || adding;
  const statusPill = enrolled
    ? <span className="pill pill-success" data-testid="passkey-status-pill">{devices.length === 1 ? 'Device approval on' : `${devices.length} devices`}</span>
    : <span className="pill pill-warning" data-testid="passkey-status-pill">Not set up</span>;

  return (
    <section
      className={`card admin-devices ${compact ? 'admin-devices-compact' : ''}`}
      // Only the manager in Settings owns the anchor, so the compact status and
      // the full card can be on screen together without duplicate ids.
      id={compact ? undefined : 'admin-devices'}
      data-testid={compact ? 'admin-devices-status' : 'admin-devices'}
    >
      <div className="card-header">
        <div>
          <h2 className="card-title">{compact ? 'Administrator device approval' : 'Registered devices'}</h2>
          <p className="card-subtitle">
            {enrolled
              ? 'Sensitive changes are confirmed by a passkey on one of these devices.'
              : 'Register a passkey so a stolen password alone cannot move money. Your device may use fingerprint, face unlock or its PIN.'}
          </p>
        </div>
        <div className="row" style={{ gap: '.5rem', alignItems: 'center' }}>
          {statusPill}
          {compact && enrolled && onManage && <button className="btn btn-sm" onClick={onManage}>Manage devices</button>}
        </div>
      </div>

      {!compact && enrolled && (
        <ul className="admin-device-list">
          {devices.map((device) => <DeviceRow key={device.id} device={device} adminApi={adminApi} onChanged={() => void passkeys.refetch()} />)}
        </ul>
      )}

      {compact && enrolled && (
        <p className="small soft" style={{ margin: 0 }}>
          {devices.length === 1 ? '1 device can approve actions' : `${devices.length} devices can approve actions`}
          {' · '}
          {devices[0].label ? devices[0].label : deviceLabel(devices[0])}
          {devices.length === 1 ? '' : ` +${devices.length - 1} more`}
        </p>
      )}

      {showForm && (
        <div className="admin-enrol">
          <div className="admin-enrol-grid">
            <label className="field">
              <span className="field-label">Current password</span>
              <input
                className="input"
                type="password"
                autoComplete="current-password"
                data-testid="passkey-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <span className="field-hint">Proves it is you before a new authenticator is bound to this account.</span>
            </label>
            <div className="admin-enrol-actions">
              <button className="btn btn-primary" data-testid="passkey-enrol" disabled={busy || !password} onClick={() => void enrol()}>
                <Icon name="lock" size={15} /> {enrolled ? 'Add this device' : 'Set up device approval'}
              </button>
              {enrolled && <button className="btn btn-ghost" onClick={() => { setAdding(false); setPassword(''); setMessage(null); }}>Cancel</button>}
            </div>
          </div>
          {enrolled && (
            <p className="tiny muted" style={{ marginBottom: 0 }}>
              Use a different phone or computer. A browser refuses to register the same authenticator twice, so a device that
              already appears above is ready to use.
            </p>
          )}
        </div>
      )}

      {!compact && enrolled && !adding && (
        <div className="row" style={{ marginTop: '.75rem' }}>
          <button className="btn btn-sm" data-testid="passkey-add-another" onClick={() => { setAdding(true); setMessage(null); }}>Add another device</button>
        </div>
      )}

      {message && (
        <div className={`alert ${message.tone === 'error' ? 'alert-danger' : 'alert-warning'}`} role="status" data-testid="passkey-error" style={{ marginTop: '.75rem' }}>
          <strong>{message.title}</strong>
          <div className="tiny">{message.body}</div>
        </div>
      )}

      {passkeys.error && <p className="tiny negative" role="alert">Could not load registered devices: {errorMessage(passkeys.error)}</p>}
    </section>
  );
}
