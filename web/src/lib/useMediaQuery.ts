import { useEffect, useState } from 'react';

/**
 * A one-question media query for layout decisions that CSS cannot make alone
 * (a drawer that must also start closed, for example). When `matchMedia` is
 * missing — older embedded browsers, test runners — the answer is `false`, which
 * is always the safe, fully-expanded default here.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(query);
    const onChange = () => setMatches(list.matches);
    onChange();
    if (typeof list.addEventListener === 'function') {
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    }
    // Safari before 14 only had the deprecated listener API.
    list.addListener(onChange);
    return () => list.removeListener(onChange);
  }, [query]);

  return matches;
}
