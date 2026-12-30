import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { Layout } from '../../web/src/app/Layout';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';
import { BrandLogo } from '../../web/src/components/BrandLogo';
import { AppLoading } from '../../web/src/components/AppLoading';

/**
 * The rebrand has one visible contract: every surface that shows the product
 * name shows "UniChess", and it shows the approved mark rather than a leftover
 * asset. These tests fail if the old name creeps back into the shell.
 */

const status = {
  mode: 'free', realMoneyEnabled: false, competitionsEnabled: false, freeChessEnabled: true,
  ledgerBaseCurrency: 'USD', freePlayGlobal: true,
};

function renderShell() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ThemeProvider>
          <AuthProvider>
            <MemoryRouter initialEntries={['/']}>
              <Layout />
            </MemoryRouter>
          </AuthProvider>
        </ThemeProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('UniChess brand surfaces', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
      if (url.includes('/api/status')) return json(status);
      if (url.includes('/api/auth/session')) return json({ user: null, csrfToken: '', mfaEnabled: false });
      return json({ items: [], unread: 0 });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); window.localStorage.clear(); });

  it('renders the UniChess lockup in the header and links home', () => {
    const { container } = renderShell();
    const header = container.querySelector('.site-header');
    expect(header).not.toBeNull();
    const link = header!.querySelector('a.brand');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('aria-label')).toBe('UniChess home');
    expect(link!.getAttribute('href')).toBe('/');
    expect(link!.textContent).toContain('UniChess');
    const mark = link!.querySelector('img.brand-mark') as HTMLImageElement;
    expect(mark).not.toBeNull();
    expect(mark.getAttribute('src')).toBe('/brand-mark.png');
    // Decorative: the wordmark carries the name, so the image must not repeat it.
    expect(mark.getAttribute('alt')).toBe('');
    expect(mark.getAttribute('aria-hidden')).toBe('true');
  });

  it('drops the old brand name from the whole shell', () => {
    const { container } = renderShell();
    expect(container.textContent).not.toMatch(/rookstone/i);
    expect(container.innerHTML).not.toMatch(/rookstone/i);
  });

  it('renders the footer lockup with the same mark', () => {
    const { container } = renderShell();
    const footer = container.querySelector('.site-footer');
    expect(footer).not.toBeNull();
    expect(footer!.textContent).toContain('UniChess');
    expect(footer!.querySelector('img.brand-mark')?.getAttribute('src')).toBe('/brand-mark.png');
  });

  it('shows a branded loading state for Suspense and the auth check', () => {
    render(<AppLoading label="Checking your session…" compact />);
    const region = screen.getByRole('status');
    expect(region.textContent).toContain('UniChess');
    expect(region.textContent).toContain('Checking your session…');
    expect(region.querySelector('img.brand-mark')).not.toBeNull();
  });

  it('keeps the wordmark as text, not an image of text', () => {
    render(<BrandLogo size="lg" />);
    expect(screen.getByText('UniChess')).toBeTruthy();
  });
});

describe('UniChess brand assets on disk', () => {
  /**
   * The splash, the manifest and the social card are static files, so nothing
   * in the React tree can prove they agree with the app. Read them directly.
   */
  it('ships an indigo splash before the bundle in index.html', () => {
    const html = readFileSync('web/index.html', 'utf8');
    expect(html).toMatch(/<title>UniChess/);
    expect(html).toMatch(/<meta name="theme-color" content="#0f1024" \/>/);
    expect(html).toMatch(/<meta name="apple-mobile-web-app-title" content="UniChess" \/>/);
    expect(html).toMatch(/<meta property="og:image" content="\/og-image\.png" \/>/);
    expect(html).toMatch(/id="boot-splash"/);
    expect(html).toMatch(/src="\/brand-mark\.png"/);
    // The splash markup must precede the module script, or it is not a splash.
    const splash = html.indexOf('id="boot-splash"');
    const bundle = html.indexOf('/src/main.tsx');
    expect(splash).toBeGreaterThan(-1);
    expect(bundle).toBeGreaterThan(-1);
    expect(splash).toBeLessThan(bundle);
    expect(html).not.toMatch(/rookstone/i);
  });

  it('declares UniChess in the manifest with the brand colours', () => {
    const manifest = JSON.parse(readFileSync('web/public/manifest.webmanifest', 'utf8'));
    expect(manifest.name).toBe('UniChess');
    expect(manifest.short_name).toBe('UniChess');
    expect(manifest.theme_color).toBe('#0f1024');
    expect(manifest.background_color).toBe('#0f1024');
    const icons: { src: string; sizes: string; purpose?: string }[] = manifest.icons;
    // Icons carry a `?v=` cache-buster (see tests/unit/brand-assets.test.ts), so
    // compare the file path and judge the versioned query separately.
    const bare = (src: string) => src.split('?')[0];
    expect(icons.some((icon) => bare(icon.src) === '/icon-192.png' && icon.sizes === '192x192')).toBe(true);
    expect(icons.some((icon) => bare(icon.src) === '/icon-512.png' && icon.sizes === '512x512')).toBe(true);
    expect(icons.some((icon) => bare(icon.src) === '/icon-512-maskable.png' && icon.purpose === 'maskable')).toBe(true);
    expect(icons.every((icon) => /\?v=2$/.test(icon.src))).toBe(true);
  });
});
