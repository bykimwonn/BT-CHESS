import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider, usePreferences } from '../../web/src/app/ThemeProvider';

function Probe() {
  const prefs = usePreferences();
  return (
    <div>
      <span data-testid="theme">{prefs.theme}</span>
      <button onClick={prefs.toggleTheme}>Toggle</button>
      <button onClick={() => prefs.set('showCoordinates', false)}>Hide coordinates</button>
      <span data-testid="coords">{String(prefs.showCoordinates)}</span>
    </div>
  );
}

describe('ThemeProvider', () => {
  it('cycles the three app themes and persists a safe document attribute', () => {
    render(<ThemeProvider><Probe /></ThemeProvider>);
    // Emerald & Gold is the default look: it is the one a new player sees.
    expect(screen.getByTestId('theme')).toHaveTextContent('emerald');
    expect(document.documentElement.dataset.theme).toBe('emerald');
    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }));
    expect(screen.getByTestId('theme')).toHaveTextContent('slate');
    expect(document.documentElement.dataset.theme).toBe('slate');
    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }));
    expect(screen.getByTestId('theme')).toHaveTextContent('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }));
    expect(screen.getByTestId('theme')).toHaveTextContent('emerald');
  });

  it('treats the old two-theme preference as Dark Slate', () => {
    localStorage.setItem('rookstone.preferences.v1', JSON.stringify({ theme: 'dark' }));
    try {
      render(<ThemeProvider><Probe /></ThemeProvider>);
      expect(screen.getByTestId('theme')).toHaveTextContent('slate');
    } finally {
      localStorage.removeItem('rookstone.preferences.v1');
    }
  });

  it('updates board preferences independently', () => {
    render(<ThemeProvider><Probe /></ThemeProvider>);
    expect(screen.getByTestId('coords')).toHaveTextContent('true');
    fireEvent.click(screen.getByRole('button', { name: 'Hide coordinates' }));
    expect(screen.getByTestId('coords')).toHaveTextContent('false');
  });

  it('keeps the mobile browser chrome colour in step with the theme', () => {
    const meta = document.createElement('meta');
    meta.name = 'theme-color';
    meta.content = '#081512';
    document.head.appendChild(meta);
    try {
      render(<ThemeProvider><Probe /></ThemeProvider>);
      // Emerald & Gold chrome, then Dark Slate, then Clean Light.
      expect(meta.content).toBe('#081512');
      fireEvent.click(screen.getByRole('button', { name: 'Toggle' }));
      expect(meta.content).toBe('#12161D');
      fireEvent.click(screen.getByRole('button', { name: 'Toggle' }));
      expect(meta.content).toBe('#F5F6F4');
      fireEvent.click(screen.getByRole('button', { name: 'Toggle' }));
      expect(meta.content).toBe('#081512');
    } finally {
      meta.remove();
    }
  });
});
