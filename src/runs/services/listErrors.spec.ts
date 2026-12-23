import { shortErrorOf } from './listErrors.js';

describe('shortErrorOf', () => {
  // Later rules (readers without FLOW_EDIT) hide a text by forms that only a whole word has, such as
  // a connection string with its password before the `@`. A word that is cut must not get that far.
  it.each([285, 290, 295])('leaves out the word that the cut at 300 would split (starting at %i)', (at) => {
    const lead = 'could not connect to the database, tried the address '.repeat(10).slice(0, at - 1) + ' ';
    const { message, userMessage } = shortErrorOf({
      message: `${lead}postgres://app:hunter2pw9@db.invalid:5432/orders is unreachable`,
      userMessage: `${lead}password=hunter2pw9-and-more is wrong`,
    });
    // The mark for the address is a word too, and stays if there is room for it.
    expect(message).toBe(at === 285 ? `${lead}[REDACTED] is ` : lead);
    expect(userMessage).toBe(lead);
  });

  it('hides what the error of a single run and its events hide, before the cut (svc-955-03)', () => {
    const rows = JSON.stringify([{ name: 'X-Api-Key', value: 'hunter2' }, { note: 'word '.repeat(80) }]);
    expect(shortErrorOf({ message: `refused: token=hunter2`, userMessage: rows })).toEqual({ message: 'refused: token=[REDACTED]', userMessage: expect.stringContaining('"X-Api-Key","value":"[REDACTED]"') as string });
  });

  it('keeps a text of 300 characters or less as it is', () => {
    const message = `${'word '.repeat(59)}12345`;
    expect(message).toHaveLength(300);
    expect(shortErrorOf({ message })).toEqual({ message });
  });
});
