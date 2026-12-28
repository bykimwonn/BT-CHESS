import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AdminDevicesCard, deviceLabel, passkeyMessage, type AdminPasskey } from '../../web/src/components/AdminDevices';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { api, type ApiOptions } from '../../web/src/lib/api';
import { startRegistration } from '@simplewebauthn/browser';

vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: vi.fn(),
  startAuthentication: vi.fn(),
}));

const DEVICE: AdminPasskey = {
  id: 'Zm9vYmFyLWNyZWRlbnRpYWwtaWQtMDAxMjM0',
  label: null,
  fingerprint: '001234',
  createdAt: '2026-12-28T19:26:06.599Z',
  lastUsedAt: null,
  deviceType: 'multiDevice',
  backedUp: true,
};

function json(body: unknown, code = 200): Response {
  return new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
}

const adminApi = <T,>(path: string, options: ApiOptions = {}): Promise<T> => api<T>(path, options);

let devices: AdminPasskey[];
let calls: Array<{ url: string; method: string; body: unknown }>;

function renderCard(options: { enrolled?: boolean; compact?: boolean; onManage?: () => void } = {}) {
  devices = options.enrolled ? [{ ...DEVICE }] : [];
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url === '/api/admin/passkeys' && method === 'GET') return json({ items: devices });
    if (url === '/api/admin/passkeys/register/options') return json({ challenge: 'challenge-value', rp: { id: 'localhost', name: 'Rookstone Arena' } });
    if (url === '/api/admin/passkeys/register/verify') {
      const label = (body as { label?: string } | undefined)?.label;
      devices = [{ ...DEVICE, label: label ?? null }];
      return json({ ok: true, items: devices });
    }
    if (url.endsWith('/label')) {
      devices = [{ ...devices[0], label: (body as { label: string }).label }];
      return json({ items: devices });
    }
    if (url.endsWith('/revoke')) {
      if ((body as { password?: string })?.password !== 'correct horse battery') return json({ error: { message: 'Enter your current admin password to remove a device' } }, 401);
      devices = [];
      return json({ items: [], remaining: 0 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AdminDevicesCard adminApi={adminApi} compact={options.compact} onManage={options.onManage} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => { vi.mocked(startRegistration).mockReset(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('administrator device approval', () => {
  it('keeps the password box away once a device is enrolled', async () => {
    const onManage = vi.fn();
    renderCard({ enrolled: true, compact: true, onManage });
    expect(await screen.findByText('Device approval on')).toBeTruthy();
    expect(screen.queryByTestId('passkey-password')).toBeNull();
    expect(screen.getByText(/Synced passkey ····001234/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Manage devices' }));
    expect(onManage).toHaveBeenCalled();
  });

  it('asks for the password only while nothing is enrolled', async () => {
    renderCard({ compact: true });
    expect(await screen.findByText('Not set up')).toBeTruthy();
    expect(screen.getByTestId('passkey-password')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Set up device approval/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Manage devices' })).toBeNull();
  });

  it('tells the operator a device is already registered instead of surfacing the raw browser error', async () => {
    renderCard({ enrolled: true });
    fireEvent.click(await screen.findByTestId('passkey-add-another'));
    fireEvent.change(screen.getByTestId('passkey-password'), { target: { value: 'correct horse battery' } });
    vi.mocked(startRegistration).mockRejectedValueOnce(Object.assign(new Error('The authenticator was previously registered'), { name: 'InvalidStateError' }));
    fireEvent.click(screen.getByRole('button', { name: /Add this device/ }));
    const alert = await screen.findByTestId('passkey-error');
    expect(alert.textContent).toContain('This device already has a passkey');
    expect(alert.textContent).not.toContain('previously registered');
    // The form closes so it cannot be re-submitted into the same failure.
    await waitFor(() => expect(screen.queryByTestId('passkey-password')).toBeNull());
  });

  it('registers a device, closes the form and shows the enrolled state', async () => {
    renderCard({ enrolled: false });
    vi.mocked(startRegistration).mockResolvedValueOnce({ id: DEVICE.id } as never);
    fireEvent.change(await screen.findByTestId('passkey-password'), { target: { value: 'correct horse battery' } });
    fireEvent.click(screen.getByRole('button', { name: /Set up device approval/ }));
    await waitFor(() => expect(devices).toHaveLength(1));
    expect(await screen.findByTestId('passkey-status-pill')).toHaveProperty('textContent', 'Device approval on');
    expect(screen.queryByTestId('passkey-password')).toBeNull();
    const verify = calls.find((call) => call.url === '/api/admin/passkeys/register/verify');
    expect(verify?.body).toEqual({ response: { id: DEVICE.id } });
  });

  it('renames and removes a registered device with the current password', async () => {
    renderCard({ enrolled: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Device name'), { target: { value: 'Pixel 8 · Chrome' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(devices[0].label).toBe('Pixel 8 · Chrome'));
    expect(await screen.findByText('Pixel 8 · Chrome')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    const removeButton = screen.getByRole('button', { name: 'Remove device' }) as HTMLButtonElement;
    expect(removeButton.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'correct horse battery' } });
    fireEvent.click(removeButton);
    await waitFor(() => expect(devices).toHaveLength(0));
    expect(await screen.findByText('Not set up')).toBeTruthy();
    // Removing the last device re-opens enrolment rather than leaving a dead end.
    expect(screen.getByTestId('passkey-password')).toBeTruthy();
  });

  it('labels devices, and translates the browser failure modes it can explain', () => {
    expect(deviceLabel({ ...DEVICE, label: 'Phone' })).toBe('Phone');
    expect(deviceLabel({ ...DEVICE, deviceType: 'singleDevice' })).toContain('This-device passkey');
    expect(deviceLabel({ ...DEVICE, deviceType: null })).toBe('Passkey ····001234');
    expect(passkeyMessage(Object.assign(new Error('x'), { name: 'NotAllowedError' })).title).toBe('Device prompt was closed');
    expect(passkeyMessage(new Error('boom')).tone).toBe('error');
  });
});
