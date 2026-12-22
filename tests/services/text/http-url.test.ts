/**
 * @fileoverview The rule for a link a publisher wrote.
 * @module tests/services/text/http-url.test
 */

import { describe, expect, it } from 'vitest';
import { httpUrl } from '@/services/text/http-url.js';

describe('httpUrl', () => {
  it.each([
    ['https://example.com/a?b=c#d', 'https://example.com/a?b=c#d'],
    ['HTTP://Example.com', 'HTTP://Example.com'],
    ['  https://example.com/a b.mp3\n', 'https://example.com/a b.mp3'],
    ['https://example.com/a\n\tb', 'https://example.com/ab'],
    ['https:/example.com/a', 'https://example.com/a'],
    ['https:example.com', 'https://example.com/'],
  ])('reads %j as %j', (value, expected) => {
    expect(httpUrl(value)).toBe(expected);
  });

  it.each([
    undefined,
    '',
    '  ',
    'mailto:host@example.com',
    'tel:+15550100',
    'javascript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,x',
    'ftp://example.com/a',
    '//example.com/a',
    '/a',
    'example.com',
    'https://',
    'http://The Show: episode 1',
  ])('drops %j', (value) => {
    expect(httpUrl(value)).toBeUndefined();
  });
});
