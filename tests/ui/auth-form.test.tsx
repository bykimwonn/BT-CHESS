import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthPage } from '../../web/src/pages/AuthPage';
import { AuthProvider } from '../../web/src/app/AuthProvider';
import { ToastProvider } from '../../web/src/app/ToastProvider';

/**
 * Sign-in UX from the audit: the browser's own validation bubbles replaced the
 * app's error messages, the login field claimed a 10-character minimum it never
 * enforced, and there was no way to reveal what had been typed.
 */

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={['/auth']}>
      <ToastProvider>
        <AuthProvider>
          <AuthPage />
        </AuthProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe('sign-in form', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ user: null, csrfToken: '', mfaEnabled: false }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('relies on its own validation instead of native browser popups', () => {
    const { container } = renderLogin();
    const form = container.querySelector('form');
    expect(form).not.toBeNull();
    expect(form!.hasAttribute('novalidate')).toBe(true);
  });

  it('describes the login password honestly', () => {
    renderLogin();
    expect(screen.getByPlaceholderText('Enter your password')).toBeTruthy();
  });

  it('lets the player reveal what they typed', () => {
    const { container } = renderLogin();
    const password = container.querySelector('input[autocomplete="current-password"]') as HTMLInputElement;
    expect(password.type).toBe('password');

    const toggle = screen.getByRole('button', { name: 'Show password' });
    fireEvent.click(toggle);

    expect(password.type).toBe('text');
    expect(screen.getByRole('button', { name: 'Hide password' })).toBeTruthy();
  });
});
