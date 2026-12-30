import { randomUUID } from 'node:crypto';
import { BytePool, type ByteRoom } from '../../shared/bytePool.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { JsonStructureCounter } from '../../shared/jsonStructure.js';

const MB = 1024 * 1024;

/**
 * Limits for one answer of a model. svc asks for at most 25,000 tokens, which are some 100 KB of text. In a stream
 * each token comes in an event of up to 300 bytes, and the whole answer once more at the end.
 */
export interface AnswerLimits {
  bytes: number;
  /** One event of a stream. */
  eventBytes: number;
  /** Values in the JSON of the answer, or of one event. */
  values: number;
  /** The same inside of texts, over all of the answer: arguments of tools are parsed again. */
  valuesInTexts: number;
  withinMs: number;
}

export const WHOLE_ANSWER: AnswerLimits = { bytes: 8 * MB, eventBytes: Infinity, values: 200_000, valuesInTexts: 500_000, withinMs: 120_000 };
export const STREAMED_ANSWER: AnswerLimits = { bytes: 24 * MB, eventBytes: 4 * MB, values: 100_000, valuesInTexts: 500_000, withinMs: 15 * 60_000 };

/** All answers that are being read, together. Ordinary ones take well under 1 MB. */
const answersInMemory = new BytePool({ bytes: requirePosIntEnv('ASSIST_ANSWER_BUDGET_MB', process.env.ASSIST_ANSWER_BUDGET_MB, 64, 24) * MB });

/** Whoever answers is not a model that behaves. Not retried by the SDKs, because the answer has begun. */
export class ModelAnswerError extends Error {
  constructor(why: string) {
    super(`The answer of the model was refused: ${why}`);
    this.name = 'ModelAnswerError';
  }
}

/** Throws as soon as an answer goes beyond its limits. */
class AnswerGauge {
  private bytes = 0;
  private eventBytes = 0;
  private lineIsEmpty = true;
  private event = new JsonStructureCounter();
  private inTexts = 0;

  constructor(private readonly limits: AnswerLimits) {}

  add(chunk: Uint8Array): void {
    this.bytes += chunk.length;
    if (this.bytes > this.limits.bytes) throw new ModelAnswerError(`it has more than ${this.limits.bytes / MB} MB`);
    if (this.limits.eventBytes === Infinity) return this.count(chunk);
    let from = 0;
    for (let at = 0; at < chunk.length; at++) {
      const byte = chunk[at];
      if (byte === 0x0d) continue;
      if (byte !== 0x0a) {
        this.lineIsEmpty = false;
        continue;
      }
      if (this.lineIsEmpty) {
        // An empty line ends an event.
        this.count(chunk.subarray(from, at));
        from = at;
        this.inTexts += this.event.inside;
        this.event = new JsonStructureCounter();
        this.eventBytes = 0;
      }
      this.lineIsEmpty = true;
    }
    this.count(chunk.subarray(from));
  }

  private count(part: Uint8Array): void {
    this.eventBytes += part.length;
    if (this.eventBytes > this.limits.eventBytes) throw new ModelAnswerError(`a part of it has more than ${this.limits.eventBytes / MB} MB`);
    this.event.add(part);
    if (this.event.outside > this.limits.values || this.inTexts + this.event.inside > this.limits.valuesInTexts) throw new ModelAnswerError('it has too many values');
  }
}

/** The same answer, whose body fails beyond the limits. They hold before anything of it is parsed. */
export async function limitAnswer(answer: Response, limits = isStream(answer) ? STREAMED_ANSWER : WHOLE_ANSWER, pool = answersInMemory): Promise<Response> {
  if (!answer.body) return answer;
  const source = answer.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const gauge = new AnswerGauge(limits);
  let body: ReadableStreamDefaultController<Uint8Array>;
  let room: ByteRoom | undefined;
  let isOver = false;
  const end = (): void => {
    isOver = true;
    clearTimeout(tooLong);
    room?.release();
  };
  const fail = (err: unknown): void => {
    if (isOver) return;
    end();
    body.error(err);
    void source.cancel(err).catch(() => undefined);
  };
  const tooLong = setTimeout(() => fail(new ModelAnswerError(`it took more than ${limits.withinMs / 1000} s`)), limits.withinMs);
  tooLong.unref();
  try {
    room = await pool.take(randomUUID(), 0, () => fail(new ModelAnswerError('too many answers are being read at the moment')));
  } catch (err) {
    clearTimeout(tooLong);
    void source.cancel(err).catch(() => undefined);
    throw err;
  }
  const limited = new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        body = controller;
      },
      pull: async (controller) => {
        try {
          const { done, value } = await source.read();
          if (isOver) return;
          if (done) {
            end();
            return controller.close();
          }
          gauge.add(value);
          await room.grow(value.length);
          if (!isOver) controller.enqueue(value);
        } catch (err) {
          fail(err);
        }
      },
      cancel: async (reason) => {
        end();
        await source.cancel(reason);
      },
    },
    // Reads only what is asked for.
    { highWaterMark: 0 },
  );
  // As a list: the headers may come from another implementation of fetch.
  return new Response(limited, { status: answer.status, statusText: answer.statusText, headers: [...answer.headers] });
}

const isStream = (answer: Response): boolean => /^text\/event-stream\b/i.test(answer.headers.get('content-type') ?? '');

/** A `fetch` for the SDKs of the models, whose answers have limits. */
export function withLimitedAnswers(send: typeof fetch): typeof fetch {
  return async (input, init) => limitAnswer(await send(input, init));
}
