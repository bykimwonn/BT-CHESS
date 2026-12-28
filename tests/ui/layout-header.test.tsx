import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Layout } from '../../web/src/app/Layout';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ThemeProvider } from '../../web/src/app/ThemeProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * Header/navigation behaviour from the UI review: phones must keep a single
 * 56px row (Create account and Install move into the menu), desktop must never
 * show the hamburger, and the compliance strip must be a dismissible one-liner.
 */

const status = {
  mode: 'free', realMoneyEnabled: false, competitionsEnabled: false, freeChessEnabled: true,
  ledgerBaseCurrency: 'USD', freePlayGlobal: true,
};

function renderLayout() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ThemeProvider>
          <AuthProvider>
            <MemoryRouter initialEntries={['/play']}>
              <Routes>
                <Route element={<Layout />}>
                  <Route path="/play" element={<div>Lobby</div>} />
                </Route>
              </Routes>
            </MemoryRouter>
          </AuthProvider>
        </ThemeProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('site header', () => {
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

  it('keeps the hamburger available and marks it as the mobile-only toggle', () => {
    const { container } = renderLayout();
    const toggle = container.querySelector('.mobile-nav-toggle');
    expect(toggle).not.toBeNull();
    // The desktop rule relies on this class combination for its specificity.
    expect(toggle!.classList.contains('btn')).toBe(true);
  });

  it('moves Create account and Install app into the drawer for phones', async () => {
    const { container } = renderLayout();
    const headerLinks = container.querySelector('.header-actions')!;
    expect(headerLinks.querySelector('.header-signup')).not.toBeNull();
    expect(headerLinks.querySelector('.header-install')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Toggle navigation/i }));

    const drawer = await screen.findByLabelText('Mobile navigation');
    expect(drawer.textContent).toMatch(/Create account/);
    expect(drawer.textContent).toMatch(/Install app/);
  });

  it('lets a visitor dismiss the one-line compliance strip', async () => {
    renderLayout();
    expect(await screen.findByText(/Free chess only/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Dismiss compliance notice/i }));
    await waitFor(() => expect(screen.queryByText(/Free chess only/i)).toBeNull());
    expect(window.localStorage.getItem('rs_status_banner_dismissed')).toBe('1');
  });
});
