import { describe, expect, it } from 'vitest';
import { isPendingStopAction, stepPendingStop } from '../session/pendingStop.js';

describe('stepPendingStop', () => {
  it('waits while working, fires after the idle state holds', () => {
    expect(stepPendingStop('working', 1)).toEqual({ kind: 'wait', idle: 0 });
    expect(stepPendingStop('thinking', 0)).toEqual({ kind: 'wait', idle: 0 });
    expect(stepPendingStop('waiting', 0)).toEqual({ kind: 'wait', idle: 1 });
    expect(stepPendingStop('waiting', 1)).toEqual({ kind: 'fire' });
  });

  it('drops when the session is gone or already closed', () => {
    expect(stepPendingStop(undefined, 0)).toEqual({ kind: 'drop' });
    expect(stepPendingStop('closed', 3)).toEqual({ kind: 'drop' });
  });

  it('accepts close and archive only', () => {
    expect(isPendingStopAction('close')).toBe(true);
    expect(isPendingStopAction('archive')).toBe(true);
    expect(isPendingStopAction('delete')).toBe(false);
  });
});
