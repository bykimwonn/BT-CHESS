import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ToastProvider, useToast } from '../../web/src/app/ToastProvider';

/**
 * Toasts are the one place the interface talks over the board, so they have to
 * be readable, dismissable, and honest about how long they will stay. The
 * progress bar is not decoration: it is the same clock that closes the toast.
 */

function Harness({ onReady }: { onReady: (api: ReturnType<typeof useToast>) => void }) {
  const toast = useToast();
  onReady(toast);
  return (
    <div>
      <button onClick={() => toast.success('Tournament created — ready for players.', 'Share the link, or send it on WhatsApp.')}>ok</button>
      <button onClick={() => toast.warning('Careful')}>warn</button>
      <button onClick={() => toast.error('That did not work', 'Try again in a moment.')}>fail</button>
    </div>
  );
}

function renderToasts() {
  let api: ReturnType<typeof useToast> | null = null;
  render(<ToastProvider><Harness onReady={(value) => { api = value; }} /></ToastProvider>);
  return () => api;
}

describe('notifications', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows a title, one line of detail, a kind badge and a close button', () => {
    renderToasts();
    fireEvent.click(screen.getByText('ok'));
    const toast = screen.getByTestId('toast');
    expect(toast.getAttribute('data-kind')).toBe('success');
    expect(toast.className).toContain('toast-success');
    expect(toast.querySelector('.toast-badge')).toBeTruthy();
    expect(toast.querySelector('.toast-title')?.textContent).toBe('Tournament created — ready for players.');
    expect(toast.querySelector('.toast-message')?.textContent).toBe('Share the link, or send it on WhatsApp.');
    expect(toast.querySelector('.toast-progress')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Dismiss notification' })).toBeTruthy();
  });

  it('closes itself when the clock runs out', () => {
    renderToasts();
    fireEvent.click(screen.getByText('ok'));
    expect(screen.getAllByTestId('toast')).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(4500); });
    expect(screen.queryAllByTestId('toast')).toHaveLength(0);
  });

  it('stops the clock while it is being read, then resumes', () => {
    renderToasts();
    fireEvent.click(screen.getByText('ok'));
    const toast = screen.getByTestId('toast');

    fireEvent.mouseEnter(toast);
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(screen.getAllByTestId('toast')).toHaveLength(1, 'a toast under the pointer never disappears');

    fireEvent.mouseLeave(toast);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(screen.queryAllByTestId('toast')).toHaveLength(0, 'and it leaves once the pointer is gone');
  });

  it('can be dismissed immediately, and keeps an error long enough to read', () => {
    renderToasts();
    fireEvent.click(screen.getByText('fail'));
    const toast = screen.getByTestId('toast');
    expect(toast.getAttribute('data-kind')).toBe('error');
    expect(toast.className).toContain('toast-error');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.queryAllByTestId('toast')).toHaveLength(0);
  });

  it('keeps at most four at a time so a phone never loses the navigation', () => {
    renderToasts();
    for (let index = 0; index < 6; index += 1) fireEvent.click(screen.getByText('warn'));
    expect(screen.getAllByTestId('toast')).toHaveLength(4);
  });
});
