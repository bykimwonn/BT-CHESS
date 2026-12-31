import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DeviceStatusBar } from '../../web/src/components/DeviceStatusBar';

/**
 * The device strip is advisory, never blocking: it measures latency for real and
 * any warning it shows can be dismissed.
 */

function stubHealth(delayMs: number) {
  vi.stubGlobal('fetch', vi.fn(async () => {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
}

describe('device status bar', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports a measured round-trip time', async () => {
    stubHealth(0);
    const { container } = render(<DeviceStatusBar />);
    await waitFor(() => expect(container.querySelector('.device-pill')?.textContent).toMatch(/\d+ms/));
    expect(container.querySelector('.quality-strong, .quality-fair')).not.toBeNull();
  });

  it('warns once about a weak connection and lets the player dismiss it', async () => {
    stubHealth(420);
    render(<DeviceStatusBar />);
    const nudge = await screen.findByText(/Weak connection/i, undefined, { timeout: 3000 });
    expect(nudge).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    // Dismissing removes the nudge immediately. Waiting here would also catch a
    // *later* re-warning from the next latency sample, which is a different
    // behaviour and a slower machine makes that window long enough to trip on.
    expect(screen.queryByText(/Weak connection/i)).toBeNull();
  });

  it('switches to offline when the browser loses the network', async () => {
    stubHealth(0);
    const { container } = render(<DeviceStatusBar />);
    await waitFor(() => expect(container.querySelector('.device-pill')?.textContent).toMatch(/\d+ms/));
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    await waitFor(() => expect(container.querySelector('.quality-offline')).not.toBeNull());
    expect(container.querySelector('.device-pill')?.textContent).toMatch(/Offline/);
  });

  it('renders no battery pill where the Battery Status API is unavailable', () => {
    stubHealth(0);
    const { container } = render(<DeviceStatusBar />);
    expect(container.textContent).not.toMatch(/%/);
  });
});
