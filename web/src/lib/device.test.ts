import { describe, expect, it } from 'vitest';
import { isApple } from './device.ts';

describe('which phones install from Safari’s Share menu', () => {
  it('knows an iPhone, and an iPad that says it is a Mac', () => {
    expect(isApple('Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)', 5)).toBe(true);
    expect(isApple('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe(true);
  });
  it('leaves out Macs, Android and Windows with a touch screen', () => {
    expect(isApple('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe(false);
    expect(isApple('Mozilla/5.0 (Linux; Android 10; K)', 5)).toBe(false);
    expect(isApple('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 10)).toBe(false);
  });
});
