import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * How many tokens an organization used on one day (UTC) with one model. Nobody is named in it: no
 * person, no flow, no text. It works without token-svc, which has the details.
 *
 * The four counters never overlap. What a vendor reports as read from its cache or written to it is
 * in `cacheReadTokens` and `cacheWriteTokens` only, and not in `inputTokens` as well. Reasoning
 * tokens are output, as vendors charge them.
 *
 * Without a foreign key: late usage of an organization that is gone must not block the run events.
 */
@Entity('token_use_days')
export class TokenUseDay {
  @PrimaryColumn({ type: 'uuid' }) organizationId!: string;
  @PrimaryColumn({ type: 'date' }) day!: string;
  /** `kf-tier` when a tier chose the model: which one it was is only told where that is allowed. */
  @PrimaryColumn({ type: 'text' }) vendor!: string;
  /** The model, or the tier. */
  @PrimaryColumn({ type: 'text' }) model!: string;
  @Column({ type: 'bigint', default: 0 }) inputTokens!: string;
  @Column({ type: 'bigint', default: 0 }) outputTokens!: string;
  @Column({ type: 'bigint', default: 0 }) cacheReadTokens!: string;
  @Column({ type: 'bigint', default: 0 }) cacheWriteTokens!: string;
  /** Reported calls. An agent step and an answer of the assistant report all their requests as one. */
  @Column({ type: 'bigint', default: 0 }) calls!: string;
}

/** What is in the totals already, as a hash of its key, so that a repeated message counts once. */
@Entity('token_use_counted')
@Index('idx_token_use_counted_at', ['countedAt'])
export class TokenUseCounted {
  @PrimaryColumn({ type: 'bytea' }) key!: Buffer;
  @Column({ type: 'timestamp with time zone', default: () => 'now()' }) countedAt!: Date;
}
