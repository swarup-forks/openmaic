/**
 * How a host reviews an uploaded file (`reviewMaterial`,
 * `lib/server/generation-run-hooks/types.ts`), and what the agent may have of
 * a file that was not allowed, or not yet.
 *
 * There is no state of its own for it: a material whose processing is `done`
 * was allowed, one that was refused has failed with `content_blocked`.
 */
import { contentBlocked, extractionFinished } from '@/lib/persistence/material-extraction-format';
import type { OwnerExtractionClaim } from '@/lib/persistence/owner-material-extraction';
import type { OwnerMaterialRecord } from '@/lib/persistence/owner-materials';
import { getGenerationRunHooks } from '@/lib/server/generation-run-hooks/registry';
import { isPlainObject } from '@/lib/server/host-hook-attributes';

import { MaterialExtractionError } from './errors';

/** How long a host may take for one answer. A run that waits holds a slot of the extractor. */
export const MATERIAL_REVIEW_TIMEOUT_MS = 30 * 60_000;

export const reviewsMaterials = (): boolean => getGenerationRunHooks().reviewMaterial !== undefined;

type Reviewed =
  | { stage: 'original'; read: () => Promise<Uint8Array> }
  | { stage: 'text'; text: string };

/**
 * Ask the host about a claimed file or its text. Returns when it is allowed;
 * throws a lasting failure when it is refused, and a passing one when the host
 * did not answer.
 */
export async function reviewMaterial(
  claim: OwnerExtractionClaim,
  reviewed: Reviewed,
  signal?: AbortSignal,
): Promise<void> {
  const { reviewMaterial: review, name } = getGenerationRunHooks();
  // A picture without text has nothing more to look at than the file.
  if (!review || (reviewed.stage === 'text' && !reviewed.text)) return;
  const { materialId, ownerId, attributes, bytes } = claim;
  let allowed: boolean;
  try {
    const answer: unknown = await answered(
      async () =>
        review({
          materialId,
          ownerId,
          currentOwnerId: ownerId,
          attributes,
          mimeType: claim.mime ?? 'application/octet-stream',
          bytes,
          ...reviewed,
        }),
      signal,
    );
    if (!isPlainObject(answer) || typeof answer.allow !== 'boolean') {
      throw new Error('answered something other than { allow: boolean }');
    }
    allowed = answer.allow;
  } catch (error) {
    signal?.throwIfAborted();
    throw new MaterialExtractionError(`reviewMaterial (${name}) failed`, true, { cause: error });
  }
  if (!allowed) {
    throw new MaterialExtractionError(
      `reviewMaterial (${name}) refused the ${reviewed.stage}`,
      false,
      { reasonCode: 'content_blocked' },
    );
  }
}

/** The answer, or a rejection once the run is cancelled or the time is up. */
async function answered<T>(ask: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  const timeout = AbortSignal.timeout(MATERIAL_REVIEW_TIMEOUT_MS);
  const ended = signal ? AbortSignal.any([signal, timeout]) : timeout;
  ended.throwIfAborted();
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(ended.reason);
    ended.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([ask(), stopped]);
  } finally {
    ended.removeEventListener('abort', stop);
  }
}

/** The agent asked for a file it may not have. The message is for the agent. */
export class MaterialWithheldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MaterialWithheldError';
  }
}

/**
 * Refuse the agent the original of a library file the host did not allow. A
 * file that was allowed and then could not be extracted stays usable: a picture
 * is looked at, and a recording played, without any text.
 */
export function assertOriginalAllowed({
  kind,
  extraction,
}: Pick<OwnerMaterialRecord, 'kind' | 'extraction'>): void {
  // An image found in a file exists only once the file was allowed.
  if (kind !== 'source') return;
  if (contentBlocked({ extraction })) {
    throw new MaterialWithheldError(
      'This material did not pass the content review and cannot be used. Do not try it again.',
    );
  }
  if (!reviewsMaterials() || extractionFinished({ extraction }) || extraction?.originalAllowed) {
    return;
  }
  throw new MaterialWithheldError(
    'This material cannot be used until it was processed: call extract_material, then ' +
      'wait_for_materials, then try again.',
  );
}
