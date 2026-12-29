import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AboutPage } from '../../web/src/pages/AboutPage';
import { WallpaperProvider, useWallpaper } from '../../web/src/app/WallpaperProvider';
import { WallpaperSettings } from '../../web/src/components/WallpaperSettings';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * About has to read like a shop front, not an architecture note: one founder
 * name, three reasons, plain words. The wallpaper has to stay a decoration —
 * a device-local picture that can never dim the board into unreadability.
 */

function renderAbout() {
  return render(<MemoryRouter><AboutPage /></MemoryRouter>);
}

describe('about page', () => {
  it('credits exactly one founder, Bongani Tshuma', () => {
    const { container } = renderAbout();
    expect(screen.getAllByText('Bongani Tshuma').length).toBeGreaterThan(0);
    const text = container.textContent ?? '';
    expect(text).toContain('BT Software Solutions');
    expect(text).toContain('Zimbabwe');
    // The earlier draft carried a middle name and a bio paragraph; neither returns.
    expect(text).not.toMatch(/Tatenda/i);
    expect(text).not.toMatch(/\+263/);
    expect(text).not.toMatch(/19\d\d/);
  });

  it('sells the game in player language, with no database or protocol words', () => {
    const { container } = renderAbout();
    const text = container.textContent ?? '';
    for (const jargon of [/PostgreSQL/i, /double-entry/i, /ledger/i, /nonce/i, /Socket\.IO/i, /WASM/i, /server-adjudicated/i, /idempotent/i]) {
      expect(text).not.toMatch(jargon);
    }
    expect(text).toMatch(/Real chess\. Fair play\./);
    expect(container.querySelectorAll('.feature-card').length).toBe(3);
  });

  it('routes help to support, the help centre and the policies', () => {
    renderAbout();
    expect(screen.getByRole('link', { name: /Contact support/ }).getAttribute('href')).toBe('/support');
    expect(screen.getByRole('link', { name: /Help centre/ }).getAttribute('href')).toBe('/help');
    expect(screen.getByRole('link', { name: /Policies/ }).getAttribute('href')).toBe('/legal');
  });
});

function WallpaperProbe() {
  const wallpaper = useWallpaper();
  return (
    <div>
      <span data-testid="preset">{wallpaper.preset}</span>
      <span data-testid="custom">{wallpaper.custom ? 'yes' : 'no'}</span>
      <span data-testid="dim">{String(wallpaper.dim)}</span>
      <WallpaperSettings />
    </div>
  );
}

function renderWallpaper() {
  return render(
    <ToastProvider>
      <WallpaperProvider><WallpaperProbe /></WallpaperProvider>
    </ToastProvider>,
  );
}

describe('wallpaper settings', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute('data-wallpaper');
    document.documentElement.style.removeProperty('--wallpaper-dim');
    document.documentElement.style.removeProperty('--wallpaper-blur');
  });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('offers the five presets and switches the app background without a reload', async () => {
    renderWallpaper();
    const group = screen.getByRole('group', { name: 'Wallpaper presets' });
    expect(within(group).getAllByRole('button').length).toBe(5);
    fireEvent.click(screen.getByRole('button', { name: /Midnight Grid/ }));
    await waitFor(() => expect(screen.getByTestId('preset').textContent).toBe('midnight-grid'));
    expect(document.documentElement.dataset.wallpaper).toBe('on');
    expect(window.localStorage.getItem('rookstone.wallpaper.v1')).toContain('midnight-grid');
    expect(screen.getByRole('button', { name: /Midnight Grid/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('refuses a picture over the size limit instead of choking storage', async () => {
    renderWallpaper();
    const input = screen.getByLabelText('Upload a wallpaper picture');
    const huge = new File([new Uint8Array(3 * 1024 * 1024)], 'huge.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [huge] } });
    expect(await screen.findByText('Could not use that picture')).toBeTruthy();
    expect(screen.getByTestId('custom').textContent).toBe('no');
    expect(window.localStorage.getItem('rookstone.wallpaper.image.v1')).toBeNull();
  });

  it('resets everything back to the clean default', async () => {
    renderWallpaper();
    fireEvent.click(screen.getByRole('button', { name: /Emerald Glow/ }));
    await waitFor(() => expect(screen.getByTestId('preset').textContent).toBe('emerald-glow'));
    fireEvent.click(screen.getByRole('button', { name: /Reset to default/ }));
    await waitFor(() => expect(screen.getByTestId('preset').textContent).toBe('default'));
    expect(document.documentElement.dataset.wallpaper).toBe('off');
    expect(window.localStorage.getItem('rookstone.wallpaper.v1')).toContain('"preset":"default"');
    expect(await screen.findByText('Wallpaper reset')).toBeTruthy();
  });

});
