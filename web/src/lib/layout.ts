import { useCallback, useState, useSyncExternalStore } from 'react';

/** Where the side-by-side layout starts. styles.css has the same width. */
const WIDE = '(width >= 1024px)';
const watch = (then: () => void): (() => void) => {
  const m = matchMedia(WIDE);
  m.addEventListener('change', then);
  return () => m.removeEventListener('change', then);
};
/** Whether there is room beside a list for what it lists. A phone shows one thing at a time. */
export const useWide = (): boolean => useSyncExternalStore(watch, () => matchMedia(WIDE).matches);

/** A choice about how a page looks, kept in this browser. */
export function useKept<T extends string>(name: string, options: readonly T[], usual: T): [T, (v: T) => void] {
  const key = `lp-view-${name}`;
  const [chosen, set] = useState<T | null>(() => {
    try {
      const kept = localStorage.getItem(key);
      return options.find((o) => o === kept) ?? null;
    } catch {
      return null;
    }
  });
  const choose = useCallback(
    (v: T) => {
      set(v);
      try {
        localStorage.setItem(key, v);
      } catch {
        /* Storage is off: the choice lasts until the page is left. */
      }
    },
    [key],
  );
  return [chosen ?? usual, choose];
}
