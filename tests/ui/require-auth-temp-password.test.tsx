import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { RequireAuth } from '../../web/src/components/RequireAuth';
import { AuthProvider } from '../../web/src/app/AuthProvider';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function renderGuard(user: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/auth/session') return json({ user, csrfToken: 'csrf', mfaEnabled: false });
    throw new Error(`Unexpected request: ${url}`);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/admin']}>
      <QueryClientProvider client={client}>
        <AuthProvider>
          <RequireAuth admin><div data-testid="admin-content">control room</div></RequireAuth>
        </AuthProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('guarded routes during a forced password change', () => {
  it('does not mount administrator pages the server would refuse', async () => {
    renderGuard({ id: 'admin-1', username: 'operator', role: 'admin', mustChangePassword: true });
    expect(await screen.findByText('Change your temporary password')).toBeTruthy();
    expect(screen.queryByTestId('admin-content')).toBeNull();
  });

  it('renders the page once the temporary password has been replaced', async () => {
    renderGuard({ id: 'admin-1', username: 'operator', role: 'admin', mustChangePassword: false });
    expect(await screen.findByTestId('admin-content')).toBeTruthy();
    expect(screen.queryByText('Change your temporary password')).toBeNull();
  });
});
