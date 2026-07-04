import { ASSIST_EVENTS } from '../events/assist.events.js';

describe('ASSIST_EVENTS', () => {
  it('uses dot-notation feature.action format per project rule', () => {
    for (const name of Object.values(ASSIST_EVENTS)) {
      // Allow 2-3 segment dot-notation: feature.action OR feature.action.subaction
      expect(name).toMatch(/^assist\.[a-z][a-z_]*\.[a-z][a-z_]+$/);
    }
  });

  it('exhaustively covers the nine event names from the spec', () => {
    expect(Object.values(ASSIST_EVENTS).sort()).toEqual(
      [
        'assist.conversation.created',
        'assist.conversation.deleted',
        'assist.conversation.reset',
        'assist.conversation.titled',
        'assist.flow.mutated',
        'assist.flow.reverted',
        'assist.message.completed',
        'assist.message.created',
        'assist.secret.created_from_form',
      ].sort(),
    );
  });
});
