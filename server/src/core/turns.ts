/**
 * So many at once for each key, and the rest wait in line, only so many of them. Answers with what gives the turn back.
 * `leaving` is told how to leave the line, and one that leaves is never called.
 */
export const turns = (most: number, mostWaiting: number, full: () => Error) => {
  const lines = new Map<string, { going: number; waiting: Set<() => void> }>();
  return async (key: string, leaving?: (leave: () => void) => void): Promise<() => void> => {
    const line = lines.get(key) ?? { going: 0, waiting: new Set() };
    lines.set(key, line);
    if (line.going < most) line.going++;
    else if (line.waiting.size >= mostWaiting) throw full();
    else
      await new Promise<void>((go) => {
        line.waiting.add(go);
        leaving?.(() => line.waiting.delete(go));
      });
    return () => {
      // Handed straight to the next in line, so nobody steps in between.
      for (const next of line.waiting) {
        line.waiting.delete(next);
        next();
        return;
      }
      if (--line.going === 0) lines.delete(key);
    };
  };
};
