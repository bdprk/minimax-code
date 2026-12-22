import type { RuntimeTool } from '@mavis/agent-core/tools';
import { describe, expect, it } from 'vitest';

import {
  hasPtcTurnChildRead,
  registerPtcChildTools,
  registerPtcTurnChildRead,
} from './catalog.js';

function fakeTool(name: string): RuntimeTool {
  return {
    def: { name },
  } as unknown as RuntimeTool;
}

describe('registerPtcTurnChildRead / hasPtcTurnChildRead', () => {
  it('returns false for an unregistered session', () => {
    expect(hasPtcTurnChildRead('unregistered-session')).toBe(false);
  });

  it('tracks whether read is present in run_code child tools and resets on non-PTC turns', () => {
    const sessionId = 'ptc-read-session';
    const runCodeWithRead = registerPtcChildTools(fakeTool('run_code'), [
      fakeTool('read'),
      fakeTool('grep'),
    ]);
    const runCodeWithoutRead = registerPtcChildTools(fakeTool('run_code'), [fakeTool('grep')]);

    registerPtcTurnChildRead(sessionId, [runCodeWithRead]);
    expect(hasPtcTurnChildRead(sessionId)).toBe(true);

    registerPtcTurnChildRead(sessionId, [runCodeWithoutRead]);
    expect(hasPtcTurnChildRead(sessionId)).toBe(false);

    registerPtcTurnChildRead(sessionId, [runCodeWithRead]);
    expect(hasPtcTurnChildRead(sessionId)).toBe(true);

    // Subsequent non-PTC turn overwrites the session entry.
    registerPtcTurnChildRead(sessionId, [fakeTool('bash')]);
    expect(hasPtcTurnChildRead(sessionId)).toBe(false);
  });
});
