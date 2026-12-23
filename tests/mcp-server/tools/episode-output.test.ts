/**
 * @fileoverview How a transcript's passage is written as Markdown, in every state its times can be in.
 * @module tests/mcp-server/tools/episode-output.test
 */

import { describe, expect, it } from 'vitest';
import { passageBlock } from '@/mcp-server/tools/episode-output.js';

describe('passageBlock', () => {
  const text = 'We open the hive.';

  it.each([
    [
      'both times',
      { end_s: 114.64, speaker: 'SPEAKER_01', start_s: 58.479 },
      '**SPEAKER_01** · 0:00:58 (58.479 s) to 0:01:54 (114.64 s) · passage 7',
    ],
    [
      'no end',
      { speaker: 'Mara', start_s: 0 },
      '**Mara** · 0:00:00 (0 s) to end not given · passage 7',
    ],
    [
      'no start',
      { end_s: 3_600 },
      'Speaker not given · start not given to 1:00:00 (3600 s) · passage 7',
    ],
    ['no times', { speaker: '*A*' }, '**\\*A\\*** · no times · passage 7'],
  ])('with %s', (_name, passage, heading) => {
    expect(passageBlock({ ...passage, index: 7, text })).toBe(
      `${heading}\n\`\`\`text\n${text}\n\`\`\``,
    );
  });
});
