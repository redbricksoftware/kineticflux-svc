import { BadRequestException, Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ChangePasswordDTO,
  LoginDTO,
  LoginResponseDTO,
  PasswordResetConfirmDTO,
  PasswordResetRequestDTO,
  ProfileResponseDTO,
  RefreshTokenSession,
  RoleMembership,
  UpdateProfileDTO,
  User,
  UserAccessResponseDTO,
  UserSummaryDTO,
} from '@kineticflux/shared-dto';
import * as bcrypt from 'bcrypt';
import { isUUID } from 'class-validator';
import { createHash, randomUUID } from 'node:crypto';
import { type EntityManager, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm';
import { ACCESS_TOKEN_SECRET_INJECT } from '../strategies/accessToken.strategy.js';
import { REFRESH_TOKEN_SECRET_INJECT, type RefreshTokenPayload } from '../strategies/refreshToken.strategy.js';
import { keyCountedLocallyWithoutRedis, ThrottlerRedisStorage } from '../../shared/throttlerRedisStorage.js';
import { MailService } from '../../mail/mail.service.js';
import { UserService } from './user.service.js';
import { addPendingLink, dropPendingLink, endPendingLinks, pendingLinks, settlePendingLink } from '../helpers/pendingPasswordLinks.js';
import { newPasswordLinkCode, type PasswordLinkCode, passwordLinkUrl } from '../utils/passwordLink.util.js';
import { assertPasswordStrength } from '../utils/passwordStrength.util.js';

export const JWT_ACCESS_EXPIRES_IN_INJECT = 'JWT_ACCESS_EXPIRES_IN_INJECT';
export const JWT_REFRESH_EXPIRES_IN_INJECT = 'JWT_REFRESH_EXPIRES_IN_INJECT';
export const WEB_BASE_URL_INJECT = 'WEB_BASE_URL_INJECT';

// Deterministic, indexable hash of a refresh-token JTI. sha256 is one-way and
// the JTI carries 122 bits of entropy (UUIDv4) so even a DB dump cannot be
// brute-forced into a usable JTI. Used by `findSessionByJti` (lookup) and
// `buildSession` (insert) to keep refresh validation at O(1).
function hashJti(jti: string): string {
  return createHash('sha256').update(jti).digest('hex');
}

// SECURITY (audit svc-M2): bumped from 10 → 12 per OWASP recommendation.
// Cost 10 was tractable on commodity GPUs; 12 quadruples the per-hash work.
// Existing hashes are upgraded transparently at next successful login.
const REFRESH_BCRYPT_ROUNDS = 12;
const PASSWORD_HASH_TARGET_ROUNDS = 12;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
/** Per account. The route has a limit per address of the caller as well. */
const PASSWORD_RESETS_PER_HOUR = 5;
// Pre-computed dummy hash used to keep the password-reset-request branch
// where the email is unknown wall-clock-equivalent to the branch where it
// matches a real user. SECURITY (audit svc-M5).
const DUMMY_RESET_HASH_INPUT = 'kf-dummy-reset-target-input-do-not-rely-on';
// Pre-computed bcrypt hash (cost 12) used to keep login() constant-time on the
// unknown-user / no-password branch: we run a real bcrypt.compare against this
// so an attacker cannot distinguish "no such user" from "wrong password" by
// response timing. SECURITY (audit M6). The plaintext is irrelevant — the hash
// only exists to give compare() the same wall-clock cost as the success path.
const DUMMY_BCRYPT_HASH = '$2b$12$M5uwdIToWPqSnV9DblS/j.SrJSsxuRKQEUUTJ8gGmUbt6MXSYiUWC';

export interface BuiltSession {
  response: LoginResponseDTO;
  refreshToken: string;
  refreshMaxAgeMs: number;
}

function expiresInToMs(spec: string): number {
  const m = /^(\d+)([smhd])$/.exec(spec.trim());
  if (!m) throw new Error(`invalid expires-in spec: ${spec}`);
  const n = Number(m[1]);
  switch (m[2]) {
    case 's':
      return n * 1000;
    case 'm':
      return n * 60 * 1000;
    case 'h':
      return n * 60 * 60 * 1000;
    case 'd':
      return n * 24 * 60 * 60 * 1000;
  }
  /* istanbul ignore next */ throw new Error(`unreachable`);
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly userService: UserService,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(RefreshTokenSession)
    private readonly sessionRepo: Repository<RefreshTokenSession>,
    private readonly jwt: JwtService,
    @Inject(ACCESS_TOKEN_SECRET_INJECT) private readonly accessSecret: string,
    @Inject(REFRESH_TOKEN_SECRET_INJECT) private readonly refreshSecret: string,
    @Inject(JWT_ACCESS_EXPIRES_IN_INJECT)
    private readonly accessExpiresIn: string,
    @Inject(JWT_REFRESH_EXPIRES_IN_INJECT)
    private readonly refreshExpiresIn: string,
    @InjectRepository(RoleMembership, 'read')
    private readonly membershipReadRepo: Repository<RoleMembership>,
    private readonly mailer: MailService,
    @Inject(WEB_BASE_URL_INJECT) private readonly webBaseUrl: string,
    private readonly counts: ThrottlerRedisStorage,
  ) {}

  /** `replacedToken`: the refresh token that the browser holds, if any. The new one takes its place. */
  async login(dto: LoginDTO, replacedToken?: string | null): Promise<BuiltSession> {
    const user = await this.userService.findActiveByEmail(dto.emailOrUserName);
    // SECURITY (audit M6): run a real bcrypt.compare against a dummy hash when
    // the user is missing or has no password, so the unknown-user branch costs
    // the same wall-clock time as a wrong-password attempt. Without this, the
    // early `throw` on the missing branch returns measurably faster and leaks
    // which emails are registered.
    if (!user || !user.hashedPassword) {
      await bcrypt.compare(dto.password, DUMMY_BCRYPT_HASH);
      throw new UnauthorizedException();
    }
    const ok = await bcrypt.compare(dto.password, user.hashedPassword);
    if (!ok) throw new UnauthorizedException();
    // SECURITY (audit svc-M2): if the stored hash uses a lower bcrypt cost
    // than the current target, transparently upgrade it on this successful
    // login. Failures here are non-fatal — log path treats it as best-effort.
    try {
      const storedRounds = bcrypt.getRounds(user.hashedPassword);
      if (storedRounds < PASSWORD_HASH_TARGET_ROUNDS) {
        const upgraded = await bcrypt.hash(dto.password, PASSWORD_HASH_TARGET_ROUNDS);
        // Not if the password was changed or taken away meanwhile, or this would restore it.
        await this.userRepo.update({ userId: user.userId, hashedPassword: user.hashedPassword }, { hashedPassword: upgraded });
      }
    } catch (err) {
      // Never block login on a rehash bookkeeping error — but surface it.
      // Identifiers only (PATTERN-NOLOG-SECRET — no password / hash).
      this.logger.warn(`bcrypt rehash on login skipped for userId=${user.userId}: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
    if (replacedToken) await this.endReplacedSession(replacedToken, user.userId);
    return this.buildSession(user.userId, (row) => this.isStillPassword(row, dto.password, user));
  }

  async refresh(payload: RefreshTokenPayload): Promise<BuiltSession> {
    const user = await this.userService.findActiveById(payload.sub);
    if (!user) throw new UnauthorizedException();

    const matched = await this.findSessionByJti(payload.sub, payload.jti);
    if (!matched) throw new UnauthorizedException();

    // SECURITY (audit M3): refresh-token rotation must be single-use. Two
    // requests presenting the same refresh token can both pass the lookup
    // above (read-then-delete is not atomic), and naively both would mint a
    // fresh session — a stolen-and-replayed token would silently succeed.
    // The update of the row with the used jti is atomic in Postgres, so exactly
    // one concurrent caller observes affected===1; the loser is rejected. The row
    // stays the same one, so that whatever ends the session ends it also when the
    // browser has not yet got the answer to this refresh (see `logout`).
    return this.buildSession(user.userId, () => true, matched);
  }

  async changePassword(userId: string, dto: ChangePasswordDTO): Promise<BuiltSession> {
    const user = await this.userService.findActiveById(userId);
    if (!user || !user.hashedPassword) throw new UnauthorizedException();
    const ok = await bcrypt.compare(dto.oldPassword, user.hashedPassword);
    if (!ok) throw new UnauthorizedException();

    assertPasswordStrength(dto.newPassword, [user.emailOrUserName, user.name]);
    const hashedPassword = await bcrypt.hash(dto.newPassword, REFRESH_BCRYPT_ROUNDS);
    const replaced = await this.replacePassword(userId, { hashedPassword }, (row) => this.isStillPassword(row, dto.oldPassword, user));
    if (!replaced) throw new UnauthorizedException();
    // D5: the caller just proved the new password in an authenticated request —
    // mint them a fresh session on the spot. Every OTHER session stays dead
    // (tokenVersion bump + purge above). buildSession reads the user again, so
    // the new access token carries tokenVersion+1, which the strategy's DB check wants.
    return this.buildSession(userId, (row) => this.isStillPassword(row, dto.newPassword, { hashedPassword }));
  }

  /**
   * Whether the password that was right for `checked` is right for the row as it is now.
   * Not by the tokenVersion: a change of the role raises that too (svc-914-07). The hash
   * also changes without the password, when a sign-in stores it with a higher cost.
   */
  private async isStillPassword(row: User, password: string, checked: Pick<User, 'hashedPassword'>): Promise<boolean> {
    if (!row.hashedPassword) return false;
    return row.hashedPassword === checked.hashedPassword || bcrypt.compare(password, row.hashedPassword);
  }

  /**
   * Sets the password and ends all sessions and every link to set one (svc-976-01), in one transaction: a refresh in between
   * would get an access token that carries the new tokenVersion (svc-914-02). `false`
   * when `mayReplace` no longer holds for the locked row.
   */
  private replacePassword(userId: string, fields: Partial<Pick<User, 'hashedPassword' | 'userVerified'>>, mayReplace: (row: User, em: EntityManager) => boolean | Promise<boolean>): Promise<boolean> {
    return this.sessionRepo.manager.transaction(async (em) => {
      const users = em.withRepository(this.userRepo);
      const row = await users.findOne({ where: { userId, isAccountActive: true }, lock: { mode: 'pessimistic_write' } });
      if (!row || !(await mayReplace(row, em))) return false;
      await users.update({ userId }, { ...fields, tokenVersion: row.tokenVersion + 1, mustChangePassword: false, passwordResetCodeHash: null, passwordResetCodeExpiresAt: null });
      await endPendingLinks(em, userId);
      await em.withRepository(this.sessionRepo).createQueryBuilder().delete().where('"userId" = :userId', { userId }).execute();
      return true;
    });
  }

  private parseResetToken(token: string): {
    userId: string;
    plaintext: string;
  } {
    const idx = token.indexOf('.');
    const userId = token.slice(0, Math.max(idx, 0));
    // Postgres answers an id that is not a UUID with an error, not with "no such user".
    if (!isUUID(userId) || idx === token.length - 1) {
      throw new BadRequestException();
    }
    return { userId, plaintext: token.slice(idx + 1) };
  }

  async requestPasswordReset(dto: PasswordResetRequestDTO): Promise<void> {
    const user = await this.userService.findActiveByEmail(dto.emailOrUserName);
    // SECURITY (audit svc-M5 + W10): the request path must be wall-clock
    // equivalent whether or not the email maps to a real account, otherwise
    // response timing leaks which emails are registered (user enumeration).
    // Both branches perform exactly ONE bcrypt.hash (the dominant cost). The
    // token persistence + email delivery on the known branch are dispatched
    // fire-and-forget (NOT awaited), so neither the DB write nor the SMTP
    // round-trip — both of which are absent on the unknown branch — can move
    // the response time. The endpoint always returns 204 regardless.
    if (!user) {
      await bcrypt.hash(DUMMY_RESET_HASH_INPUT, REFRESH_BCRYPT_ROUNDS);
      return;
    }

    const code = await newPasswordLinkCode(PASSWORD_RESET_TTL_MS);

    // Fire-and-forget: persist the reset token then send the email out of the
    // request path. Awaiting these would add the DB-write + SMTP latency only on
    // the known-user branch and reintroduce the timing oracle. Failures are
    // logged with identifiers only (PATTERN-NOLOG-SECRET — never the token).
    void this.dispatchPasswordResetEmail(user, code);
  }

  private async dispatchPasswordResetEmail({ userId, emailOrUserName, hashedPassword }: User, code: PasswordLinkCode): Promise<void> {
    try {
      // Whoever knows the address could fill the mailbox, from ever new addresses of their
      // own. Beyond the limit nothing is stored either: the last code we sent is good for
      // an hour, so for at least as long as this lasts. (svc-018-06) With the password in the
      // key, because a link that was used is good for nothing more. (svc-962-07)
      const key = keyCountedLocallyWithoutRedis(`password-reset-${userId}-${hashedPassword ?? ''}`);
      const { isBlocked } = await this.counts.increment(key, PASSWORD_RESET_TTL_MS, PASSWORD_RESETS_PER_HOUR, 0, 'password-reset');
      if (isBlocked) return await this.counts.takeBack(key, 'password-reset');
      const mail = {
        to: emailOrUserName,
        subject: 'Reset your Kinetic Flux password',
        body: `Click to reset your password: ${passwordLinkUrl(this.webBaseUrl, userId, code)}\n\n` + `This link expires in 1 hour. If you didn't request this, ignore this email.`,
      };
      const db = this.sessionRepo.manager;
      let pending: string | undefined;
      try {
        pending = await addPendingLink(db, userId, code);
        await this.mailer.send(mail);
      } catch (err) {
        // Only mails that went out count, and only their link takes the place of the last one.
        await this.counts.takeBack(key, 'password-reset');
        if (pending) await dropPendingLink(db, pending);
        throw err;
      }
      const sent = pending;
      await db.transaction((em) => settlePendingLink(em, userId, sent));
    } catch (err) {
      // Identifiers only — never the reset token or hash.
      this.logger.warn(`password-reset dispatch failed for userId=${userId}: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
  }

  async confirmPasswordReset(dto: PasswordResetConfirmDTO): Promise<void> {
    const { userId, plaintext } = this.parseResetToken(dto.token);
    // The pending ones first: a code moves from there to the user, so in the other order
    // one that moves between the two reads would be seen in neither place. (svc-983-01)
    const good = await pendingLinks(this.sessionRepo.manager, userId);
    // From the primary: right after the mail the replica may not have the code yet. (svc-986-02)
    const user = await this.userRepo.findOne({ where: { userId, isAccountActive: true } });
    if (!user) throw new BadRequestException();
    const { passwordResetCodeHash, passwordResetCodeExpiresAt } = user;
    if (passwordResetCodeHash && passwordResetCodeExpiresAt && passwordResetCodeExpiresAt.getTime() >= Date.now()) good.push(passwordResetCodeHash);
    let used: string | undefined;
    for (const hash of good) if (await bcrypt.compare(plaintext, hash)) used = hash;
    if (!used) throw new BadRequestException();

    assertPasswordStrength(dto.newPassword, [user.emailOrUserName, user.name]);
    const hashedPassword = await bcrypt.hash(dto.newPassword, REFRESH_BCRYPT_ROUNDS);
    // The code is part of the condition, so of two requests that use it at once
    // only one sets the password.
    const replaced = await this.replacePassword(userId, { hashedPassword, userVerified: true /* the link went to this address */ }, async (row, em) => row.passwordResetCodeHash === used || (await pendingLinks(em, userId)).includes(used));
    if (!replaced) throw new BadRequestException();
  }

  async logout(payload: RefreshTokenPayload): Promise<void> {
    // By the session, not by the jti: a refresh that is still on its way to the
    // browser has replaced that, and its cookie would sign the person in again.
    if (payload.sid) {
      await this.sessionRepo.delete({ refreshTokenSessionId: payload.sid });
      return;
    }
    const matched = await this.findSessionByJti(payload.sub, payload.jti);
    if (matched) {
      await this.sessionRepo.delete({
        refreshTokenSessionId: matched.refreshTokenSessionId,
      });
    }
  }

  /** As `logout`, when somebody else signs in without a sign-out before it. */
  private async endReplacedSession(token: string, newUserId: string): Promise<void> {
    let payload: RefreshTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<RefreshTokenPayload>(token, { secret: this.refreshSecret, algorithms: ['HS256'] });
    } catch {
      return; // expired or not ours: it opens nothing
    }
    if (payload.sub !== newUserId) await this.logout(payload);
  }

  /** Whether this token can be exchanged for a new one: its session goes on, and it was not used yet. */
  async hasSession({ sub, jti }: RefreshTokenPayload): Promise<boolean> {
    return (await this.findSessionByJti(sub, jti)) !== null;
  }

  private async findSessionByJti(userId: string, jti: string): Promise<RefreshTokenSession | null> {
    // Indexed O(1) lookup by sha256(jti). Replaces a previous O(N×bcrypt)
    // loop that took 25–60s once a user accumulated >100 refresh sessions
    // (e.g. during Playwright suites that log in once per test).
    const session = await this.sessionRepo.findOne({
      where: { jtiSha256: hashJti(jti), user: { userId } },
    });
    return session ?? null;
  }

  /** Opens a fresh session for an active user (used after accepting an invitation as a new account). */
  async openSessionForUser(userId: string, replacedToken?: string | null): Promise<BuiltSession> {
    if (replacedToken) await this.endReplacedSession(replacedToken, userId);
    return this.buildSession(userId, () => true);
  }

  /**
   * Opens a session if `mayOpen` still holds. Whatever ends all sessions of a
   * person changes the user row and deletes the sessions. With that row locked,
   * a session is opened either before, and is deleted, or not at all (svc-911-02).
   * With `renewed` that session goes on, if its jti was not used meanwhile.
   */
  private async buildSession(userId: string, mayOpen: (user: User) => boolean | Promise<boolean>, renewed?: RefreshTokenSession): Promise<BuiltSession> {
    const jti = randomUUID();
    const refreshMaxAgeMs = expiresInToMs(this.refreshExpiresIn);

    const { user, sid, signedInAt, userPermissions } = await this.sessionRepo.manager.transaction(async (em) => {
      const sessions = em.withRepository(this.sessionRepo);
      const row = await em.withRepository(this.userRepo).findOne({ where: { userId, isAccountActive: true }, lock: { mode: 'pessimistic_read' } });
      if (!row || !(await mayOpen(row))) throw new UnauthorizedException();
      // Not before the lock: whatever ends a right raises the tokenVersion, so rights that were
      // read earlier would go into a token with the new one, and stay in force. (svc-962-03)
      const userPermissions = await this.userService.computeUserPermissions(userId, em);
      const fields = { jtiSha256: hashJti(jti), expiresAt: new Date(Date.now() + refreshMaxAgeMs), lastUsed: new Date() };
      if (renewed) {
        const { refreshTokenSessionId, jtiSha256, standardFields } = renewed;
        const { affected } = await sessions.update({ refreshTokenSessionId, jtiSha256 }, fields);
        if (affected !== 1) throw new UnauthorizedException();
        return { user: row, sid: refreshTokenSessionId, signedInAt: standardFields.createdDate, userPermissions };
      }
      const { refreshTokenSessionId, standardFields } = await sessions.save(sessions.create({ ...fields, platform: 'web', user: row }));
      return { user: row, sid: refreshTokenSessionId, signedInAt: standardFields.createdDate, userPermissions };
    });

    const accessToken = await this.jwt.signAsync(
      {
        sub: user.userId,
        username: user.emailOrUserName,
        tokenVersion: user.tokenVersion,
        userPermissions,
        // By the clock of the database, so that sessions of two servers compare. The web app
        // needs that when the answer to a refresh comes after another person signed in.
        auth_time: signedInAt && signedInAt.getTime() / 1000,
      },
      {
        secret: this.accessSecret,
        expiresIn: this.accessExpiresIn,
      } as JwtSignOptions,
    );

    const refreshToken = await this.jwt.signAsync({ sub: user.userId, jti, sid } satisfies RefreshTokenPayload, {
      secret: this.refreshSecret,
      expiresIn: this.refreshExpiresIn,
    } as JwtSignOptions);

    return {
      response: {
        accessToken,
        user: this.toSummary(user),
      },
      refreshToken,
      refreshMaxAgeMs,
    };
  }

  async updateProfile(userId: string, dto: UpdateProfileDTO): Promise<UserSummaryDTO> {
    // Map the allowed fields EXPLICITLY (field-by-field) rather than spreading
    // the DTO — a spread+cast would write any extra key that slipped past
    // validation straight onto the User row (mass-assignment). Only these four
    // profile fields are user-editable here.
    const patch: Pick<Partial<User>, 'name' | 'preferredLanguage' | 'preferredTheme' | 'notificationPreferences'> = {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.preferredLanguage !== undefined) patch.preferredLanguage = dto.preferredLanguage;
    if (dto.preferredTheme !== undefined) patch.preferredTheme = dto.preferredTheme;
    if (dto.notificationPreferences !== undefined) patch.notificationPreferences = dto.notificationPreferences;
    // Entity-typed partial cast to QueryDeepPartialEntity at the repo boundary —
    // TypeORM deep-partials the `Record<string,unknown>` jsonb column into an
    // incompatible shape otherwise. Same boundary-cast convention as
    // flowRunVertexResult.service.ts; the safety property (explicit allow-listed
    // fields, no spread/mass-assignment) is enforced by `patch` above, not the cast.
    await this.userRepo.update({ userId }, patch as QueryDeepPartialEntity<User>);
    // From the primary: a replica may not have the change yet. (svc-019-05)
    const refreshed = await this.userRepo.findOne({ where: { userId } });
    if (!refreshed?.isAccountActive) throw new UnauthorizedException();
    return this.toSummary(refreshed);
  }

  async getProfile(userId: string): Promise<ProfileResponseDTO> {
    const user = await this.userService.findActiveById(userId);
    if (!user) throw new UnauthorizedException();
    const memberships = await this.loadMembershipsForProfile(userId);
    return {
      user: this.toSummary(user),
      memberships: memberships.map((m) => ({
        roleMembershipId: m.roleMembershipId,
        roleId: m.roleId,
        organizationId: m.organizationId ?? null,
        isActive: m.isActive,
      })),
    };
  }

  protected async loadMembershipsForProfile(userId: string): Promise<RoleMembership[]> {
    // Cross-org by design: profile shows every membership the user holds across
    // every org. The `@cross-org:` marker opts this query out of the
    // MissingOrgFilter guard. The join finds no deleted organization. (svc-962-09)
    return this.membershipReadRepo
      .createQueryBuilder('m')
      .comment('@cross-org: profile membership list across all orgs')
      .leftJoin('m.organization', 'o')
      .where('m.userId = :userId', { userId })
      .andWhere('(m.organizationId IS NULL OR o.organizationId IS NOT NULL)')
      .getMany();
  }

  async getUserAccess(userId: string): Promise<UserAccessResponseDTO> {
    return {
      userPermissions: await this.userService.computeUserPermissions(userId),
    };
  }

  toSummary(user: User): UserSummaryDTO {
    return {
      userId: user.userId,
      emailOrUserName: user.emailOrUserName,
      name: user.name,
      preferredLanguage: user.preferredLanguage,
      preferredTheme: user.preferredTheme,
      isAccountActive: user.isAccountActive,
      mustChangePassword: user.mustChangePassword,
    };
  }
}
