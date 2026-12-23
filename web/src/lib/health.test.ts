import { describe, expect, it } from 'vitest';
import { contactLine } from './health.ts';

describe('a line from the back of an insurance card', () => {
  it('links a number or a website, and nothing else', () => {
    for (const [line, name, value, href] of [
      ['Customer service: 800-555-0100', 'Customer service', '800-555-0100', 'tel:8005550100'],
      ['Find a doctor: 800-555-CARE (2273)', 'Find a doctor', '800-555-CARE (2273)', 'tel:8005552273'],
      ['Main: 800-555-0100 EXT 5', 'Main', '800-555-0100 EXT 5', 'tel:8005550100'],
      ['Hours: 8-5 M-F', 'Hours', '8-5 M-F', null],
      ['Office: 123 MAIN ST', 'Office', '123 MAIN ST', null],
      ['Printed: 2026-01-02', 'Printed', '2026-01-02', null],
      ['TTY: 711', 'TTY', '711', 'tel:711'],
      ['Pharmacy: www.example.com/rx', 'Pharmacy', 'www.example.com/rx', 'https://www.example.com/rx'],
      ['https://example.com', '', 'https://example.com', 'https://example.com'],
      ['Hours: 9 to 5 on weekdays', 'Hours', '9 to 5 on weekdays', null],
      ['Site: javascript:alert(1)', 'Site', 'javascript:alert(1)', null],
      ['Show this card', '', 'Show this card', null],
    ] as const)
      expect(contactLine(line)).toEqual({ name, value, href });
  });
});
