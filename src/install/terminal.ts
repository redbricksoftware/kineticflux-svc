/** The commands in this folder are read by a person, not by a log collector. */
export const say = (text: string): void => void process.stdout.write(`${text}\n`);

export const complain = (text: string): void => void process.stderr.write(`${text}\n`);
