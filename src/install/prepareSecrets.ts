import { prepareSecrets } from './secretFiles.js';
import { complain, say } from './terminal.js';

/** `node dist/install/prepareSecrets.js <folder> [<folder of the database>]`: the first step of deploy/simple and deploy/full. */
const [folder, databaseFolder] = process.argv.slice(2);
if (!folder) {
  complain('Name the folder for the secrets.');
  process.exit(2);
}
try {
  const { made } = prepareSecrets(folder, databaseFolder);
  say(made === 0 ? 'The secrets are there.' : `${made} secret(s) made.`);
} catch (err) {
  complain((err as Error).message);
  process.exit(1);
}
