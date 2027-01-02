import 'reflect-metadata';
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Logger } from '@nestjs/common';
import { KFLogger } from '@kineticflux/logger';
import { createBuiltinStore, createVaultClient } from '../secretRefs/createSecretStore.js';
import { deleteOld, moveSecrets } from '../secretRefs/maintenance/moveSecrets.js';
import { rotateMasterKey } from '../secretRefs/maintenance/rotateMasterKey.js';
import { NEW_MASTER_KEY, readMasterKey, type SecretStoreKind } from '../secretRefs/secretStore.config.js';
import { connectAlone, readState, whileNoSvcRuns, whileNothingMoves } from '../secretRefs/services/secretStoreSession.js';
import { SVC_ORG_VAULT_DECRYPT_POLICY, SVC_ORG_VAULT_DECRYPT_POLICY_BODY } from '../orgVault/services/vaultPolicyProvisioner.service.js';

/**
 * What an operator does with the secret store: `npm run secret-store -- <command>`
 * from source, `npm run secret-store:prod -- <command>` from a build. It reads the
 * same settings as svc. README, "Where secrets are stored".
 */
const USAGE = `Commands:
  new-key <file>         makes a master key for the built-in store, in a new file that only you can read
  status                 says where the secrets are, and under which master key
  rotate-key             changes the master key, from SECRET_STORE_KEY_FILE to SECRET_STORE_NEW_KEY_FILE. Stop svc first.
  move <builtin|vault>   moves all secrets to the other store. Stop svc first. [--leave-unreadable]
  delete-old             deletes what the store that is no longer in use still has`;

Logger.overrideLogger(new KFLogger({ service: 'svc' }));
const say = (text: string): void => void process.stdout.write(`${text}\n`);

const commands: Record<string, (argument: string | undefined, leaveUnreadable: boolean) => Promise<void>> = {
  async 'new-key'(file) {
    if (!file) throw new Error('Give the name of the file to make.');
    // Never over an existing one: that may be the only copy of a key in use.
    const handle = await open(file, 'wx', 0o600);
    try {
      await handle.writeFile(`${randomBytes(32).toString('base64')}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    say(`${file} has a new key. Keep a copy of it apart from the backups of the database: without it the secrets are lost.`);
  },

  async status() {
    const client = await connectAlone();
    try {
      const state = await readState(client);
      if (!state) return say('No svc has used this database yet. The first one that starts decides where the secrets are, with SECRET_STORE.');
      say(`The secrets are in the store "${state.store}"${state.store === 'builtin' ? `, under the master key ${state.masterKeyId}` : ''}.`);
      const { rows } = await client.query<{ store: string; n: number }>(`SELECT "store", count(*)::int AS "n" FROM "secret_store_leftovers" GROUP BY "store"`);
      for (const { store, n } of rows) say(store === state.store ? `A move to it did not end.` : `The store "${store}" still has ${n} secret(s): copies of a move that did not end, or what was there before one.`);
    } finally {
      await client.end();
    }
  },

  async 'rotate-key'() {
    const next = readMasterKey(NEW_MASTER_KEY);
    const nextId = next.id;
    const count = await whileNoSvcRuns((client) => rotateMasterKey(client, () => readMasterKey(), next));
    say(count === null ? `The secrets are under the new key ${nextId} already.` : `Done: ${count} data key(s) are under the new key ${nextId}.`);
    say('Start svc with the new key as SECRET_STORE_KEY_FILE. Keep the old one as long as you keep backups of the database from before.');
  },

  async move(target, leaveUnreadable) {
    if (target !== 'builtin' && target !== 'vault') throw new Error('Say where to: move builtin, or move vault.');
    await withStores(async (stores) => {
      const from = other(target);
      const count = await whileNoSvcRuns(async (client) => {
        if (target === 'vault') await stores.vault.writePolicy(SVC_ORG_VAULT_DECRYPT_POLICY, SVC_ORG_VAULT_DECRYPT_POLICY_BODY);
        return moveSecrets({ client, from: { kind: from, store: stores[from] }, to: { kind: target, store: stores[target] }, masterKeyId: stores.masterKeyId, leaveUnreadable, say });
      });
      say(`Done: ${count} secret(s) are in the store "${target}" and were read back. Start svc with SECRET_STORE=${target}, and make a new backup of the database.`);
      say('The old store still has them. When you have seen that all works, delete them there: delete-old.');
    });
  },

  async 'delete-old'() {
    await withStores(async (stores) => {
      await whileNothingMoves(async (client) => {
        const state = await readState(client);
        if (!state) return say('There is nothing to delete.');
        const old = other(state.store);
        const count = await deleteOld(client, stores[state.store], { kind: old, store: stores[old] });
        say(`Done: ${count} secret(s) were deleted in the store "${old}".`);
        if (old === 'vault' && count > 0) say('svc may not delete keys in Vault. When you no longer need Vault for this installation, its administrator can delete the keys org-kek-… and org-unseal-… of the transit engine there.');
      });
    });
  },
};

const other = (kind: SecretStoreKind): SecretStoreKind => (kind === 'vault' ? 'builtin' : 'vault');

async function withStores(work: (stores: { vault: ReturnType<typeof createVaultClient>; builtin: Awaited<ReturnType<typeof createBuiltinStore>>; masterKeyId: string }) => Promise<void>): Promise<void> {
  // The commands write their own line to the audit log.
  const notRecorded = () => undefined;
  const masterKey = readMasterKey();
  const vault = await reachableVault(notRecorded);
  const builtin = await createBuiltinStore(masterKey, notRecorded);
  try {
    await work({ vault, builtin, masterKeyId: masterKey.id });
  } finally {
    await builtin.onApplicationShutdown();
  }
}

/** Both stores are needed, and here a wrong setting must not look like something else later. */
async function reachableVault(notRecorded: () => void): Promise<ReturnType<typeof createVaultClient>> {
  if (!process.env.VAULT_ADDR) throw new Error('Set VAULT_ADDR, and VAULT_TOKEN or the VAULT_APPROLE_* variables, as svc has them when it uses Vault.');
  const vault = createVaultClient(notRecorded);
  try {
    await vault.transitListKeys();
  } catch (err) {
    throw new Error(`Vault at ${process.env.VAULT_ADDR} does not work with these settings. Check VAULT_ADDR, the token or AppRole, and that Vault is unsealed and has the transit engine. Nothing was changed. (${(err as Error).message})`, { cause: err });
  }
  return vault;
}

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { 'leave-unreadable': { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false } } });
  const [name = '', argument, ...rest] = positionals;
  if (values.help) say(USAGE);
  else if (!Object.hasOwn(commands, name) || rest.length > 0) throw new Error(`There is no such command.\n${USAGE}`);
  else await commands[name](argument, values['leave-unreadable']);
} catch (err) {
  // The message only. The errors of the database that reach this have no values in it.
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
