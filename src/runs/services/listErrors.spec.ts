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
    expect(message).toBe(lead);
    expect(userMessage).toBe(lead);
  });

  it('keeps a text of 300 characters or less as it is', () => {
    const message = `${'word '.repeat(59)}12345`;
    expect(message).toHaveLength(300);
    expect(shortErrorOf({ message })).toEqual({ message });
  });
});
