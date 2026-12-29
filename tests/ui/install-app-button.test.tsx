import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { InstallAppButton } from '../../web/src/components/InstallAppButton';

/**
 * The install pill is the first thing a new visitor sees next to the brand, so it
 * must use the same line-icon set as every other control. It previously carried a
 * leftover text glyph (U+2913) that ignored the theme colour and sat off-centre.
 */
function renderPill() {
  return render(<MemoryRouter><InstallAppButton /></MemoryRouter>);
}

describe('install app pill', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('draws the shared icon instead of the old download glyph', () => {
    renderPill();
    const pill = screen.getByRole('button', { name: 'Install UniChess app' });
    expect(pill.textContent).not.toContain('⤓');
    const icon = pill.querySelector('svg');
    expect(icon).not.toBeNull();
    // Inherits the button's colour and optical size like every other action.
    expect(icon?.getAttribute('stroke')).toBe('currentColor');
    expect(icon?.getAttribute('width')).toBe('16');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(pill.textContent).toContain('Install app');
  });

  it('falls back to the instructions dialog when the browser offers no prompt', () => {
    renderPill();
    fireEvent.click(screen.getByRole('button', { name: 'Install UniChess app' }));
    expect(screen.getByRole('dialog', { name: 'Install UniChess' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
