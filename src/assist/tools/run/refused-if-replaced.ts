import { flowChangedSinceQuestion, isStaleVersion } from '../../services/flow-changed-meanwhile.js';

/** For a production run, whose yes was for the version that was live then (svc-968-04). */
export const refusedIfReplaced = <T>(run: Promise<T>): Promise<T> =>
  run.catch((e: unknown) => {
    throw isStaleVersion(e) ? flowChangedSinceQuestion({ which: 'published' }) : e;
  });
