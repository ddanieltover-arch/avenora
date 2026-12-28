/**
 * @license Apache-2.0
 * Avenora Fintech Platform — Customer Identity & Authentication Service
 *
 * Provides:
 * - Scrypt password verification & registration with duplicate prevention
 * - Session lifecycle: creation, rotation, revocation, expiration
 * - Single-use, short-lived password reset tokens
 * - RFC 6238 TOTP Multi-factor authentication enrollment & verification
 * - Role-Based Access Control (RBAC) & customer tenant data isolation
 * - Brute-force rate limiting and account lockout guards
 */

import type { KycStatus as PrismaKycStatus, User as PrismaUser, UserRole as PrismaUserRole, UserStatus as PrismaUserStatus } from '@prisma/client';
import { prisma } from '../db/prisma.ts';
import { SecurityService } from './security.service.ts';
import { defaultLedgerService } from './ledger.service.ts';
import { defaultAuditService } from './audit.service.ts';
import { defaultEmailService, voidEmail } from './email.service.ts';
import { getValidatedConfig } from '../../config/env.config.ts';
import { isKycBypassEnabled } from '../../config/prototypeAccess.ts';

export type UserRole = 'CUSTOMER' | 'SUPPORT' | 'COMPLIANCE_REVIEWER' | 'ADMIN' | 'SUPER_ADMIN';
export type UserStatus = 'ACTIVE' | 'SUSPENDED' | 'LOCKED' | 'PENDING_VERIFICATION';
export type KycStatus =
  | 'NOT_STARTED'
  | 'IN_PROGRESS'
  | 'SUBMITTED'
  | 'UNDER_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'NEEDS_MORE_INFORMATION';

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  fullName: string;
  phoneNumber: string;
  transactionPinHash: string;
  countryCode: string;
  role: UserRole;
  status: UserStatus;
  kycStatus: KycStatus;
  mfaEnabled: boolean;
  mfaSecret?: string;
  mfaRecoveryCodes?: string[]; // hashed recovery codes
  failedLoginAttempts: number;
  lockedUntil?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  ipAddress?: string;
  userAgent?: string;
  isRevoked: boolean;
  /** True after post-login PIN unlock (or immediately after registration). */
  transactionPinUnlocked: boolean;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface PasswordResetTokenRecord {
  id: string;
  userId: string;
  tokenHash: string;
  isUsed: boolean;
  expiresAt: Date;
  createdAt: Date;
}

export interface AuthSuccessResult {
  user: Omit<UserRecord, 'passwordHash' | 'transactionPinHash' | 'mfaSecret' | 'mfaRecoveryCodes'>;
  sessionToken: string;
  expiresAt: Date;
  transactionPinUnlocked: boolean;
}

export class AuthService {
  private usersByEmail = new Map<string, UserRecord>();
  private usersById = new Map<string, UserRecord>();
  private sessionsByTokenHash = new Map<string, SessionRecord>();
  private resetTokensByHash = new Map<string, PasswordResetTokenRecord>();

  // Rate limiting / Lockout config
  private readonly MAX_FAILED_ATTEMPTS = 5;
  private readonly LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
  private readonly SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
  private readonly RESET_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes

  private readyPromise: Promise<void>;

  constructor() {
    this.readyPromise = this.bootstrap();
  }

  public whenReady(): Promise<void> {
    return this.readyPromise;
  }

  private async bootstrap(): Promise<void> {
    try {
      await this.hydrateFromDatabase();
    } catch (err) {
      console.error('[auth] bootstrap failed to hydrate from database; continuing with on-demand lookups:', err);
    }
    try {
      await this.seedPrimaryAdminAccount();
    } catch (err) {
      console.error('[auth] bootstrap failed to seed primary admin account:', err);
    }
  }

  private userFromPrisma(row: PrismaUser): UserRecord {
    let mfaRecoveryCodes: string[] | undefined;
    if (row.mfaRecoveryCodes) {
      try {
        const parsed = JSON.parse(row.mfaRecoveryCodes);
        if (Array.isArray(parsed)) {
          mfaRecoveryCodes = parsed.filter((c): c is string => typeof c === 'string');
        }
      } catch {
        mfaRecoveryCodes = undefined;
      }
    }
    return {
      id: row.id,
      email: row.email,
      passwordHash: row.passwordHash,
      fullName: row.fullName,
      phoneNumber: row.phoneNumber || '',
      transactionPinHash: row.transactionPinHash || '',
      countryCode: row.countryCode,
      role: row.role as UserRole,
      status: row.status as UserStatus,
      kycStatus: row.kycStatus as KycStatus,
      mfaEnabled: row.mfaEnabled,
      mfaSecret: row.mfaSecret ?? undefined,
      mfaRecoveryCodes,
      failedLoginAttempts: row.failedLoginAttempts,
      lockedUntil: row.lockedUntil ?? undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private cachePutUser(user: UserRecord): void {
    this.usersByEmail.set(user.email.toLowerCase(), user);
    this.usersById.set(user.id, user);
  }

  private async persistUserCreate(user: UserRecord): Promise<void> {
    await prisma.user.create({
      data: {
        id: user.id,
        email: user.email.toLowerCase(),
        passwordHash: user.passwordHash,
        fullName: user.fullName,
        phoneNumber: user.phoneNumber,
        transactionPinHash: user.transactionPinHash,
        countryCode: user.countryCode,
        role: user.role as PrismaUserRole,
        status: user.status as PrismaUserStatus,
        kycStatus: user.kycStatus as PrismaKycStatus,
        mfaEnabled: user.mfaEnabled,
        mfaSecret: user.mfaSecret ?? null,
        mfaRecoveryCodes: user.mfaRecoveryCodes ? JSON.stringify(user.mfaRecoveryCodes) : null,
        failedLoginAttempts: user.failedLoginAttempts,
        lockedUntil: user.lockedUntil ?? null,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
    });
  }

  private async persistUserUpdate(user: UserRecord): Promise<void> {
    user.updatedAt = new Date();
    await prisma.user.update({
      where: { id: user.id },
      data: {
        email: user.email.toLowerCase(),
        passwordHash: user.passwordHash,
        fullName: user.fullName,
        phoneNumber: user.phoneNumber,
        transactionPinHash: user.transactionPinHash,
        countryCode: user.countryCode,
        role: user.role as PrismaUserRole,
        status: user.status as PrismaUserStatus,
        kycStatus: user.kycStatus as PrismaKycStatus,
        mfaEnabled: user.mfaEnabled,
        mfaSecret: user.mfaSecret ?? null,
        mfaRecoveryCodes: user.mfaRecoveryCodes ? JSON.stringify(user.mfaRecoveryCodes) : null,
        failedLoginAttempts: user.failedLoginAttempts,
        lockedUntil: user.lockedUntil ?? null,
        updatedAt: user.updatedAt,
      },
    });
    this.cachePutUser(user);
  }

  private async hydrateFromDatabase(): Promise<void> {
    const users = await prisma.user.findMany();
    for (const row of users) {
      this.cachePutUser(this.userFromPrisma(row));
    }

    const sessions = await prisma.session.findMany({
      where: {
        isRevoked: false,
        expiresAt: { gt: new Date() },
      },
    });
    for (const row of sessions) {
      const session: SessionRecord = {
        id: row.id,
        userId: row.userId,
        tokenHash: row.tokenHash,
        ipAddress: row.ipAddress ?? undefined,
        userAgent: row.userAgent ?? undefined,
        isRevoked: row.isRevoked,
        transactionPinUnlocked: row.transactionPinUnlocked,
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
      this.sessionsByTokenHash.set(session.tokenHash, session);
    }

    const resetTokens = await prisma.passwordResetToken.findMany({
      where: {
        isUsed: false,
        expiresAt: { gt: new Date() },
      },
    });
    for (const row of resetTokens) {
      const record: PasswordResetTokenRecord = {
        id: row.id,
        userId: row.userId,
        tokenHash: row.tokenHash,
        isUsed: row.isUsed,
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
      };
      this.resetTokensByHash.set(record.tokenHash, record);
    }
  }

  /** Single operational admin for local / prototype control-center access. */
  private async seedPrimaryAdminAccount(): Promise<void> {
    const email = 'support@avenorabank.org';
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      this.cachePutUser(this.userFromPrisma(existing));
      return;
    }
    if (this.usersByEmail.has(email)) {
      return;
    }
    const passwordHash = await SecurityService.hashPassword('AvenoraPassword2026!');
    const transactionPinHash = await SecurityService.hashPassword('1234');
    const user = this.createUserInternal({
      id: 'usr_staff_support_admin_01',
      email,
      passwordHash,
      fullName: 'Avenora Support Admin',
      phoneNumber: '12025550100',
      transactionPinHash,
      countryCode: 'US',
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
      kycStatus: 'APPROVED',
      mfaEnabled: true,
      mfaSecret: 'JBSWY3DPEHPK3PXP',
    });
    await this.persistUserCreate(user);
  }

  /**
   * Creates staff fixtures for automated tests only. Never called from the app constructor.
   */
  public async seedStaffUsersForAutomatedTests(): Promise<void> {
    await this.readyPromise;
    if (this.usersByEmail.has('admin.super@avenora.internal')) {
      return;
    }
    const defaultPassword = 'AvenoraPassword2026!';
    const hash = await SecurityService.hashPassword(defaultPassword);
    const defaultPinHash = await SecurityService.hashPassword('1234');

    const staff: Array<Omit<UserRecord, 'failedLoginAttempts' | 'createdAt' | 'updatedAt'>> = [
      {
      id: 'usr_staff_support_01',
      email: 'support.lead@avenora.internal',
      passwordHash: hash,
      fullName: 'Elena Rostova (Support)',
      phoneNumber: '12025550200',
      transactionPinHash: defaultPinHash,
      countryCode: 'US',
      role: 'SUPPORT',
      status: 'ACTIVE',
      kycStatus: 'APPROVED',
      mfaEnabled: true,
      mfaSecret: 'JBSWY3DPEHPK3PXP',
      },
      {
      id: 'usr_staff_compliance_01',
      email: 'compliance.lead@avenora.internal',
      passwordHash: hash,
      fullName: 'Maria Chen (Compliance)',
      phoneNumber: '12025550201',
      transactionPinHash: defaultPinHash,
      countryCode: 'US',
      role: 'COMPLIANCE_REVIEWER',
      status: 'ACTIVE',
      kycStatus: 'APPROVED',
      mfaEnabled: true,
      mfaSecret: 'JBSWY3DPEHPK3PXP',
      },
      {
      id: 'usr_staff_ops_admin_01',
      email: 'admin.ops@avenora.internal',
      passwordHash: hash,
      fullName: 'Marcus Sterling (Ops Admin)',
      phoneNumber: '12025550202',
      transactionPinHash: defaultPinHash,
      countryCode: 'US',
      role: 'ADMIN',
      status: 'ACTIVE',
      kycStatus: 'APPROVED',
      mfaEnabled: true,
      mfaSecret: 'JBSWY3DPEHPK3PXP',
      },
      {
      id: 'usr_staff_admin_01',
      email: 'admin.super@avenora.internal',
      passwordHash: hash,
      fullName: 'David Thorne (Super Admin)',
      phoneNumber: '12025550203',
      transactionPinHash: defaultPinHash,
      countryCode: 'US',
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
      kycStatus: 'APPROVED',
      mfaEnabled: true,
      mfaSecret: 'JBSWY3DPEHPK3PXP',
      },
    ];

    for (const entry of staff) {
      const existing = await prisma.user.findUnique({ where: { email: entry.email } });
      if (existing) {
        this.cachePutUser(this.userFromPrisma(existing));
        continue;
      }
      const user = this.createUserInternal(entry);
      await this.persistUserCreate(user);
    }
  }

  private createUserInternal(user: Omit<UserRecord, 'failedLoginAttempts' | 'createdAt' | 'updatedAt'>): UserRecord {
    const fullRecord: UserRecord = {
      ...user,
      failedLoginAttempts: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.cachePutUser(fullRecord);
    return fullRecord;
  }

  /**
   * Registers a new customer with duplicate email protection.
   */
  public async registerCustomer(params: {
    email: string;
    password: string;
    fullName: string;
    phoneNumber: string;
    transactionPin: string;
    countryCode?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<AuthSuccessResult> {
    await this.readyPromise;
    const emailNorm = params.email.trim().toLowerCase();

    const existing = await this.resolveUserByEmail(emailNorm, { forceRefresh: true });
    if (existing) {
      throw new Error('An account with this email address already exists.');
    }

    if (params.password.length < 8) {
      throw new Error('Password must be at least 8 characters long.');
    }

    const phoneDigits = params.phoneNumber.replace(/\D/g, '');
    if (phoneDigits.length < 7 || phoneDigits.length > 15) {
      throw new Error('Enter a valid phone number (7–15 digits).');
    }

    if (!/^\d{4}$/.test(params.transactionPin)) {
      throw new Error('Transaction PIN must be exactly 4 digits.');
    }

    const passwordHash = await SecurityService.hashPassword(params.password);
    const transactionPinHash = await SecurityService.hashPassword(params.transactionPin);
    const userId = `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    const user = this.createUserInternal({
      id: userId,
      email: emailNorm,
      passwordHash,
      fullName: params.fullName.trim(),
      phoneNumber: phoneDigits,
      transactionPinHash,
      countryCode: params.countryCode?.toUpperCase() || 'US',
      role: 'CUSTOMER', // Customers NEVER self-assign roles
      // Inactive until compliance approves KYC (prototype bypass starts ACTIVE).
      status: isKycBypassEnabled() ? 'ACTIVE' : 'PENDING_VERIFICATION',
      kycStatus: isKycBypassEnabled() ? 'APPROVED' : 'NOT_STARTED',
      mfaEnabled: false,
    });

    try {
      await this.persistUserCreate(user);
    } catch (err) {
      this.usersByEmail.delete(emailNorm);
      this.usersById.delete(userId);
      throw err;
    }

    // Automatically provision user's personal chart of account liabilities in the ledger (Neon + cache)
    await defaultLedgerService.provisionCustomerAccountsDurable(userId, user.fullName, user.countryCode);

    // Best-effort welcome email — never block registration
    void defaultEmailService
      .sendWelcomeEmail({ to: user.email, fullName: user.fullName })
      .catch((err) => console.error('[auth] welcome email failed:', err));

    // Create session — unlock PIN immediately; user just set it during registration
    return this.createSession(user, params.ipAddress, params.userAgent, {
      transactionPinUnlocked: true,
    });
  }

  /**
   * Authenticates a user with password, lockout protection, and optional MFA validation.
   */
  public async login(params: {
    email: string;
    password: string;
    totpCode?: string;
    recoveryCode?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<{ requiresMfa: boolean; authResult?: AuthSuccessResult }> {
    await this.readyPromise;
    const emailNorm = params.email.trim().toLowerCase();
    let user = await this.resolveUserByEmail(emailNorm, { forceRefresh: true });

    if (!user && emailNorm === 'support@avenorabank.org') {
      try {
        await this.seedPrimaryAdminAccount();
        user = await this.resolveUserByEmail(emailNorm, { forceRefresh: true });
      } catch (err) {
        console.error('[auth] on-demand primary admin seed failed during login:', err);
      }
    }

    // Generic error to prevent user enumeration
    const genericAuthError = new Error('Invalid email or password.');

    if (!user) {
      // Execute dummy verify to mitigate timing attacks
      await SecurityService.verifyPassword('dummy', 'scrypt:salt:00');
      throw genericAuthError;
    }

    // Check account lockout
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      const waitMinutes = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60000);
      throw new Error(`Account temporarily locked due to excessive failed attempts. Please try again in ${waitMinutes} minutes.`);
    }

    // Check password
    const isPasswordValid = await SecurityService.verifyPassword(params.password, user.passwordHash);
    if (!isPasswordValid) {
      user.failedLoginAttempts += 1;
      if (user.failedLoginAttempts >= this.MAX_FAILED_ATTEMPTS) {
        user.lockedUntil = new Date(Date.now() + this.LOCKOUT_DURATION_MS);
        voidEmail(
          'login-lockout',
          defaultEmailService.sendLoginLockoutEmail({
            to: user.email,
            fullName: user.fullName,
            lockMinutes: Math.ceil(this.LOCKOUT_DURATION_MS / 60000),
          }),
        );
      }
      await this.persistUserUpdate(user);
      throw genericAuthError;
    }

    // Password is valid - reset failed attempts
    user.failedLoginAttempts = 0;
    user.lockedUntil = undefined;
    await this.persistUserUpdate(user);

    // SUSPENDED / LOCKED users may still authenticate (browse / see notices).
    // Financial operations are blocked separately via requireTransactionEligible.

    // Restore normal KYC when bypass is off: undo auto-approvals that never went through review.
    if (!isKycBypassEnabled() && user.role === 'CUSTOMER' && user.kycStatus === 'APPROVED') {
      try {
        const { defaultKycService } = await import('./kyc.service.ts');
        await defaultKycService.whenReady();
        const profile = await defaultKycService.resolveOrCreateProfile(user.id);
        const bypassOnly =
          !profile.reviewedAt ||
          profile.residentialAddress?.street === 'Prototype address pending KYC submission';
        if (bypassOnly) {
          const restoredStatus = profile.submittedAt ? 'SUBMITTED' : 'NOT_STARTED';
          user.kycStatus = restoredStatus;
          profile.status = restoredStatus;
          profile.updatedAt = new Date();
          const { defaultDomesticBankAccountService } = await import('./domesticBankAccount.service.ts');
          defaultDomesticBankAccountService.clearPrimaryAccountForUser(user.id);
          await this.persistUserUpdate(user);
        }
        await this.syncCustomerActivationFromKycAsync(user.id);
      } catch {
        /* non-blocking */
      }
    } else if (!isKycBypassEnabled() && user.role === 'CUSTOMER') {
      await this.syncCustomerActivationFromKycAsync(user.id);
    }

    // MFA Check
    if (user.mfaEnabled && user.mfaSecret) {
      if (!params.totpCode && !params.recoveryCode) {
        return { requiresMfa: true };
      }

      if (params.totpCode) {
        const config = getValidatedConfig();
        const isDemoBypass =
          config.PROTOTYPE_MODE &&
          params.totpCode === '123456' &&
          (user.email.endsWith('@avenora.internal') || user.email === 'support@avenorabank.org');
        const isTotpValid = isDemoBypass || SecurityService.verifyTotpCode(user.mfaSecret, params.totpCode);
        if (!isTotpValid) {
          throw new Error('Invalid MFA verification code.');
        }
      } else if (params.recoveryCode) {
        const hashedAttempt = SecurityService.hashToken(params.recoveryCode.trim().toUpperCase());
        const codeIndex = (user.mfaRecoveryCodes || []).indexOf(hashedAttempt);
        if (codeIndex === -1) {
          throw new Error('Invalid or already used recovery code.');
        }
        // Consume single-use recovery code
        user.mfaRecoveryCodes?.splice(codeIndex, 1);
        await this.persistUserUpdate(user);
      }
    }

    // Create session (with session rotation)
    const authResult = await this.createSession(user, params.ipAddress, params.userAgent);
    return { requiresMfa: false, authResult };
  }

  /**
   * Resolve a session from the in-memory map, falling back to Postgres so
   * serverless instances that did not create the session still accept it.
   */
  private async resolveSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const cached = this.sessionsByTokenHash.get(tokenHash);
    if (cached) return cached;

    try {
      const row = await prisma.session.findUnique({ where: { tokenHash } });
      if (!row) return null;

      const session: SessionRecord = {
        id: row.id,
        userId: row.userId,
        tokenHash: row.tokenHash,
        ipAddress: row.ipAddress ?? undefined,
        userAgent: row.userAgent ?? undefined,
        isRevoked: row.isRevoked,
        transactionPinUnlocked: row.transactionPinUnlocked,
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
      this.sessionsByTokenHash.set(tokenHash, session);
      return session;
    } catch (err) {
      console.error('[auth] failed to resolve session by token hash:', err);
      return null;
    }
  }

  /**
   * Resolve a user by email from Postgres (or cache), so cold serverless instances
   * and multi-instance password updates never return stale or missing users.
   */
  private async resolveUserByEmail(
    email: string,
    options?: { forceRefresh?: boolean },
  ): Promise<UserRecord | null> {
    const emailNorm = email.trim().toLowerCase();
    if (!emailNorm) return null;

    if (!options?.forceRefresh) {
      const cached = this.usersByEmail.get(emailNorm);
      if (cached) return cached;
    }

    try {
      const row =
        (await prisma.user.findUnique({ where: { email: emailNorm } })) ??
        (await prisma.user.findFirst({
          where: { email: { equals: emailNorm, mode: 'insensitive' } },
        }));
      if (row) {
        const user = this.userFromPrisma(row);
        this.cachePutUser(user);
        return user;
      }
      return null;
    } catch (err) {
      console.error('[auth] failed to resolve user by email from database:', err);
      return this.usersByEmail.get(emailNorm) ?? null;
    }
  }

  /** Resolve a password reset token from Postgres or cache across serverless instances. */
  private async resolvePasswordResetTokenByHash(
    tokenHash: string,
  ): Promise<PasswordResetTokenRecord | null> {
    try {
      const row = await prisma.passwordResetToken.findUnique({ where: { tokenHash } });
      if (row) {
        const record: PasswordResetTokenRecord = {
          id: row.id,
          userId: row.userId,
          tokenHash: row.tokenHash,
          isUsed: row.isUsed,
          expiresAt: row.expiresAt,
          createdAt: row.createdAt,
        };
        this.resetTokensByHash.set(tokenHash, record);
        return record;
      }
      return null;
    } catch (err) {
      console.error('[auth] failed to resolve password reset token from database:', err);
      return this.resetTokensByHash.get(tokenHash) ?? null;
    }
  }

  /** Resolve a user from cache, falling back to Postgres when needed. */
  private async resolveUserById(
    userId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<UserRecord | null> {
    if (!options?.forceRefresh) {
      const cached = this.usersById.get(userId);
      if (cached) return cached;
    }

    try {
      const row = await prisma.user.findUnique({ where: { id: userId } });
      if (!row) return null;

      const user = this.userFromPrisma(row);
      this.cachePutUser(user);
      return user;
    } catch (err) {
      console.error('[auth] failed to resolve user by ID from database:', err);
      return this.usersById.get(userId) ?? null;
    }
  }

  /** Public cache+DB user lookup for services that must not miss cold serverless instances. */
  public async ensureUserById(userId: string): Promise<UserRecord | null> {
    return this.resolveUserById(userId);
  }

  /**
   * Re-read mutable account activation fields from Neon so multi-instance
   * KYC approvals are visible without waiting for a process restart.
   */
  private async refreshAccountActivationFields(user: UserRecord): Promise<void> {
    try {
      const row = await prisma.user.findUnique({
        where: { id: user.id },
        select: { status: true, kycStatus: true },
      });
      if (!row) return;
      if (user.status !== row.status) {
        user.status = row.status as UserStatus;
      }
      if (user.kycStatus !== row.kycStatus) {
        user.kycStatus = row.kycStatus as KycStatus;
      }
    } catch (err) {
      console.error('[auth] failed to refresh account status from database:', user.id, err);
    }
  }

  /**
   * Validates a session token and returns the authenticated user.
   */
  public async validateSession(sessionToken: string): Promise<UserRecord | null> {
    if (!sessionToken) return null;
    try {
    await this.readyPromise;
    } catch {
      // Continue even if initial background hydration had a delay
    }

    const tokenHash = SecurityService.hashToken(sessionToken);
    const session = await this.resolveSessionByTokenHash(tokenHash);

    if (!session) return null;

    if (session.isRevoked) return null;

    if (session.expiresAt < new Date()) {
      session.isRevoked = true;
      session.updatedAt = new Date();
      void prisma.session
        .updateMany({
          where: { tokenHash },
          data: { isRevoked: true, updatedAt: session.updatedAt },
        })
        .catch((err) => console.error('[auth] failed to revoke expired session:', err));
      return null;
    }

    // Sliding session extension: if less than 12 hours remaining, extend by 24h
    const now = Date.now();
    if (session.expiresAt.getTime() - now < 12 * 60 * 60 * 1000) {
      session.expiresAt = new Date(now + this.SESSION_TTL_MS);
      session.updatedAt = new Date();
      void prisma.session
        .updateMany({
          where: { tokenHash },
          data: { expiresAt: session.expiresAt, updatedAt: session.updatedAt },
        })
        .catch((err) => console.error('[auth] failed to extend active session:', err));
    }

    const user = await this.resolveUserById(session.userId);
    if (!user) {
      return null;
    }

    // Pick up status/kycStatus written by another instance after KYC review.
    await this.refreshAccountActivationFields(user);

    // Keep sessions valid for PENDING_VERIFICATION / SUSPENDED / LOCKED so
    // customers can sign in, complete KYC, view notices, and sign out.
    // Transactions remain frozen by requireTransactionEligible.
    return user;
  }

  /**
   * Revokes a session (Logout).
   */
  public async revokeSession(sessionToken: string): Promise<boolean> {
    const tokenHash = SecurityService.hashToken(sessionToken);
    const session = this.sessionsByTokenHash.get(tokenHash);
    if (session) {
      session.isRevoked = true;
      session.updatedAt = new Date();
      await prisma.session.updateMany({
        where: { tokenHash },
        data: { isRevoked: true, updatedAt: session.updatedAt },
      });
      return true;
    }
    await prisma.session.updateMany({
      where: { tokenHash },
      data: { isRevoked: true, updatedAt: new Date() },
    });
    return false;
  }

  /**
   * Revokes all active sessions for a user (e.g. after password reset).
   */
  public async revokeAllUserSessions(userId: string): Promise<void> {
    for (const session of this.sessionsByTokenHash.values()) {
      if (session.userId === userId) {
        session.isRevoked = true;
        session.updatedAt = new Date();
      }
    }
    await prisma.session.updateMany({
      where: { userId, isRevoked: false },
      data: { isRevoked: true, updatedAt: new Date() },
    });
  }

  /**
   * Initiates password reset workflow: generates single-use short-lived token
   * and dispatches it via Resend when email is configured.
   */
  public async requestPasswordReset(
    email: string
  ): Promise<{ token?: string; emailSent?: boolean }> {
    await this.readyPromise;
    const user = await this.resolveUserByEmail(email, { forceRefresh: true });
    if (!user) {
      // Safe no-op to prevent user enumeration
      return {};
    }

    const rawToken = SecurityService.generateSecureToken(32);
    const tokenHash = SecurityService.hashToken(rawToken);

    const record: PasswordResetTokenRecord = {
      id: `prt_${Date.now()}`,
      userId: user.id,
      tokenHash,
      isUsed: false,
      expiresAt: new Date(Date.now() + this.RESET_TOKEN_TTL_MS),
      createdAt: new Date(),
    };

    this.resetTokensByHash.set(tokenHash, record);
    await prisma.passwordResetToken.create({
      data: {
        id: record.id,
        userId: record.userId,
        tokenHash: record.tokenHash,
        isUsed: false,
        expiresAt: record.expiresAt,
        createdAt: record.createdAt,
      },
    });

    const emailResult = await defaultEmailService.sendPasswordResetEmail({
      to: user.email,
      fullName: user.fullName,
      resetToken: rawToken,
    });

    const config = getValidatedConfig();
    // Only expose the raw token in non-production / when email was skipped (prototype DX)
    const exposeDebugToken =
      !emailResult.sent || config.PROTOTYPE_MODE || config.NODE_ENV !== 'production';

    return {
      token: exposeDebugToken ? rawToken : undefined,
      emailSent: emailResult.sent,
    };
  }

  /**
   * Completes password reset using single-use token.
   */
  public async resetPassword(token: string, newPassword: string): Promise<void> {
    await this.readyPromise;
    if (newPassword.length < 8) {
      throw new Error('New password must be at least 8 characters long.');
    }

    const tokenHash = SecurityService.hashToken(token);
    const resetRecord = await this.resolvePasswordResetTokenByHash(tokenHash);

    if (!resetRecord || resetRecord.isUsed || resetRecord.expiresAt < new Date()) {
      throw new Error('Password reset token is invalid or has expired.');
    }

    const user = await this.resolveUserById(resetRecord.userId, { forceRefresh: true });
    if (!user) {
      throw new Error('User not found.');
    }

    // Mark single-use token as used immediately
    resetRecord.isUsed = true;
    await prisma.passwordResetToken.update({
      where: { id: resetRecord.id },
      data: { isUsed: true },
    });

    // Update password
    user.passwordHash = await SecurityService.hashPassword(newPassword);
    await this.persistUserUpdate(user);

    // Invalidate all existing sessions to enforce security hygiene
    await this.revokeAllUserSessions(user.id);

    voidEmail(
      'password-reset-completed',
      defaultEmailService.sendPasswordResetCompletedEmail({
        to: user.email,
        fullName: user.fullName,
      }),
    );
  }

  /**
   * Authenticated password change.
   */
  public async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    await this.readyPromise;
    if (newPassword.length < 8) {
      throw new Error('New password must be at least 8 characters long.');
    }

    const user = await this.resolveUserById(userId, { forceRefresh: true });
    if (!user) {
      throw new Error('User not found.');
    }

    const isValid = await SecurityService.verifyPassword(currentPassword, user.passwordHash);
    if (!isValid) {
      throw new Error('Current password does not match.');
    }

    user.passwordHash = await SecurityService.hashPassword(newPassword);
    await this.persistUserUpdate(user);

    voidEmail(
      'password-changed',
      defaultEmailService.sendPasswordChangedEmail({
        to: user.email,
        fullName: user.fullName,
      }),
    );
  }

  /**
   * Initiates TOTP MFA enrollment: returns secret and otpauth URI.
   */
  public async startMfaEnrollment(userId: string): Promise<{ secret: string; otpauthUri: string }> {
    await this.readyPromise;
    const user = await this.resolveUserById(userId, { forceRefresh: true });
    if (!user) throw new Error('User not found');

    const secret = SecurityService.generateTotpSecret();
    const otpauthUri = SecurityService.generateTotpUri(user.email, secret);

    return { secret, otpauthUri };
  }

  /**
   * Confirms TOTP MFA enrollment by validating initial 6-digit code.
   */
  public async confirmMfaEnrollment(userId: string, secret: string, code: string): Promise<{ recoveryCodes: string[] }> {
    await this.readyPromise;
    const user = await this.resolveUserById(userId, { forceRefresh: true });
    if (!user) throw new Error('User not found');

    const isValid = SecurityService.verifyTotpCode(secret, code);
    if (!isValid) {
      throw new Error('Invalid verification code. Please check your authenticator clock.');
    }

    const { rawCodes, hashedCodes } = SecurityService.generateRecoveryCodes();

    user.mfaEnabled = true;
    user.mfaSecret = secret;
    user.mfaRecoveryCodes = hashedCodes;
    await this.persistUserUpdate(user);

    voidEmail(
      'mfa-enrolled',
      defaultEmailService.sendMfaEnrolledEmail({
        to: user.email,
        fullName: user.fullName,
      }),
    );

    return { recoveryCodes: rawCodes };
  }

  public getUserById(id: string): UserRecord | undefined {
    return this.usersById.get(id);
  }

  /** CUSTOMER accounts only (after auth hydration). Used by KYC admin queue completeness. */
  public async listCustomers(): Promise<UserRecord[]> {
    await this.readyPromise;
    return Array.from(this.usersById.values()).filter((u) => u.role === 'CUSTOMER');
  }

  /** Persist a cached user row to Neon (call after mutating kycStatus/status outside AuthService). */
  public async saveUser(userId: string): Promise<void> {
    const user = this.usersById.get(userId);
    if (!user) return;
    await this.persistUserUpdate(user);
  }

  public saveUserSoon(userId: string): void {
    void this.saveUser(userId).catch((err) =>
      console.error('[auth] failed to persist user:', userId, err),
    );
  }

  /**
   * Keeps customer account activation aligned with KYC approval.
   * - APPROVED → ACTIVE (transactions permitted)
   * - Any other KYC state → PENDING_VERIFICATION (inactive; no transactions)
   * Does not override admin SUSPENDED / LOCKED holds.
   */
  public syncCustomerActivationFromKyc(userId: string): UserStatus | undefined {
    const user = this.usersById.get(userId);
    if (!user || user.role !== 'CUSTOMER') return undefined;
    if (user.status === 'SUSPENDED' || user.status === 'LOCKED') {
      return user.status;
    }
    let changed = false;
    if (isKycBypassEnabled() && user.kycStatus === 'APPROVED') {
      if (user.status !== 'ACTIVE') {
        user.status = 'ACTIVE';
        user.updatedAt = new Date();
        changed = true;
      }
      if (changed) {
        void this.persistUserUpdate(user).catch((err) =>
          console.error('[auth] failed to persist KYC activation:', err),
        );
      }
      return user.status;
    }
    const prevStatus = user.status;
    const nextStatus: UserStatus =
      user.kycStatus === 'APPROVED' ? 'ACTIVE' : 'PENDING_VERIFICATION';
    if (user.status !== nextStatus) {
      user.status = nextStatus;
      user.updatedAt = new Date();
      changed = true;
      if (nextStatus === 'PENDING_VERIFICATION' && prevStatus === 'ACTIVE') {
        voidEmail(
          'pending-verification',
          defaultEmailService.sendPendingVerificationEmail({
            to: user.email,
            fullName: user.fullName,
          }),
        );
      }
    }
    if (changed) {
      void this.persistUserUpdate(user).catch((err) =>
        console.error('[auth] failed to persist KYC activation:', err),
      );
    }
    return user.status;
  }

  private async syncCustomerActivationFromKycAsync(userId: string): Promise<UserStatus | undefined> {
    // syncCustomerActivationFromKyc schedules a durable write; await a tick so callers can continue after cache update.
    return this.syncCustomerActivationFromKyc(userId);
  }

  /** Resolve a customer by email (case-insensitive) or internal user id. */
  public resolveUserByEmailOrId(query: string): UserRecord | undefined {
    const trimmed = query.trim();
    if (!trimmed) return undefined;
    const byEmail = this.usersByEmail.get(trimmed.toLowerCase());
    if (byEmail) return byEmail;
    return this.usersById.get(trimmed);
  }

  public sanitizeUser(
    user: UserRecord,
  ): Omit<UserRecord, 'passwordHash' | 'transactionPinHash' | 'mfaSecret' | 'mfaRecoveryCodes'> {
    const { passwordHash, transactionPinHash, mfaSecret, mfaRecoveryCodes, ...safeUser } = user;
    return safeUser;
  }

  /** Returns whether the current session has completed post-login PIN unlock. */
  public async isTransactionPinUnlocked(sessionToken: string): Promise<boolean> {
    if (!sessionToken) return false;
    await this.readyPromise;
    const tokenHash = SecurityService.hashToken(sessionToken);
    const session = await this.resolveSessionByTokenHash(tokenHash);
    if (!session || session.isRevoked || session.expiresAt < new Date()) return false;
    return session.transactionPinUnlocked === true;
  }

  /**
   * Verifies the 4-digit transaction PIN for the session user and unlocks the session.
   * Uses the same lockout counters as password login.
   */
  public async unlockSessionWithTransactionPin(
    sessionToken: string,
    transactionPin: string,
  ): Promise<{ transactionPinUnlocked: true }> {
    await this.readyPromise;

    if (!/^\d{4}$/.test(transactionPin)) {
      throw new Error('Transaction PIN must be exactly 4 digits.');
    }

    const tokenHash = SecurityService.hashToken(sessionToken);
    const session = await this.resolveSessionByTokenHash(tokenHash);
    if (!session || session.isRevoked || session.expiresAt < new Date()) {
      throw new Error('Invalid or expired session.');
    }

    const user = await this.resolveUserById(session.userId);
    if (!user) {
      throw new Error('Invalid or expired session.');
    }

    await this.assertTransactionPinForUser(user, transactionPin);

    session.transactionPinUnlocked = true;
    session.updatedAt = new Date();
    await prisma.session.update({
      where: { id: session.id },
      data: { transactionPinUnlocked: true, updatedAt: session.updatedAt },
    });
    return { transactionPinUnlocked: true };
  }

  /**
   * Verifies a transaction PIN for a money-moving operation (does not unlock the session).
   */
  public async verifyTransactionPinForUser(userId: string, transactionPin: string): Promise<void> {
    await this.readyPromise;

    if (!/^\d{4}$/.test(transactionPin)) {
      throw new Error('Transaction PIN must be exactly 4 digits.');
    }

    const user = await this.resolveUserById(userId);
    if (!user) {
      throw new Error('Invalid transaction PIN.');
    }

    await this.assertTransactionPinForUser(user, transactionPin);
  }

  private async assertTransactionPinForUser(user: UserRecord, transactionPin: string): Promise<void> {
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      const waitMinutes = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60000);
      throw new Error(
        `Account temporarily locked due to excessive failed attempts. Please try again in ${waitMinutes} minutes.`,
      );
    }

    const isValid = await SecurityService.verifyPassword(transactionPin, user.transactionPinHash);
    if (!isValid) {
      user.failedLoginAttempts += 1;
      user.updatedAt = new Date();
      if (user.failedLoginAttempts >= this.MAX_FAILED_ATTEMPTS) {
        user.lockedUntil = new Date(Date.now() + this.LOCKOUT_DURATION_MS);
        voidEmail(
          'login-lockout',
          defaultEmailService.sendLoginLockoutEmail({
            to: user.email,
            fullName: user.fullName,
            lockMinutes: Math.ceil(this.LOCKOUT_DURATION_MS / 60000),
          }),
        );
      }
      await this.persistUserUpdate(user);
      throw new Error('Invalid transaction PIN.');
    }

    user.failedLoginAttempts = 0;
    user.lockedUntil = undefined;
    await this.persistUserUpdate(user);
  }

  private async createSession(
    user: UserRecord,
    ipAddress?: string,
    userAgent?: string,
    options?: { transactionPinUnlocked?: boolean },
  ): Promise<AuthSuccessResult> {
    const rawSessionToken = SecurityService.generateSecureToken(32);
    const tokenHash = SecurityService.hashToken(rawSessionToken);
    const expiresAt = new Date(Date.now() + this.SESSION_TTL_MS);
    const transactionPinUnlocked = options?.transactionPinUnlocked === true;

    const session: SessionRecord = {
      id: `ses_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      userId: user.id,
      tokenHash,
      ipAddress,
      userAgent,
      isRevoked: false,
      transactionPinUnlocked,
      expiresAt,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await prisma.session.create({
      data: {
        id: session.id,
        userId: session.userId,
        tokenHash: session.tokenHash,
        ipAddress: session.ipAddress ?? null,
        userAgent: session.userAgent ?? null,
        isRevoked: false,
        transactionPinUnlocked,
        expiresAt: session.expiresAt,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      },
    });

    this.sessionsByTokenHash.set(tokenHash, session);

    return {
      user: this.sanitizeUser(user),
      sessionToken: rawSessionToken,
      expiresAt,
      transactionPinUnlocked,
    };
  }

  /**
   * Retrieves all users for operations management (sanitized only).
   * Restricted to staff roles: SUPPORT, COMPLIANCE_REVIEWER, ADMIN, SUPER_ADMIN.
   */
  public async getAllUsersForAdmin(params: {
    actorRole: UserRole;
    search?: string;
    roleFilter?: string;
    statusFilter?: string;
    kycFilter?: string;
    sortBy?: string;
    sortDir?: string;
    limit?: number;
    offset?: number;
  }): Promise<{
    total: number;
    limit: number;
    offset: number;
    users: Array<Omit<UserRecord, 'passwordHash' | 'transactionPinHash' | 'mfaSecret' | 'mfaRecoveryCodes'>>;
  }> {
    await this.readyPromise;
    const allowed: UserRole[] = ['SUPPORT', 'COMPLIANCE_REVIEWER', 'ADMIN', 'SUPER_ADMIN'];
    if (!allowed.includes(params.actorRole)) {
      throw new Error('Access denied: Staff role required.');
    }

    let list = Array.from(this.usersById.values());

    if (params.roleFilter && params.roleFilter !== 'ALL') {
      list = list.filter((u) => u.role === params.roleFilter);
    }
    if (params.statusFilter && params.statusFilter !== 'ALL') {
      list = list.filter((u) => u.status === params.statusFilter);
    }
    if (params.kycFilter && params.kycFilter !== 'ALL') {
      list = list.filter((u) => u.kycStatus === params.kycFilter);
    }
    if (params.search) {
      const q = params.search.toLowerCase().trim();
      list = list.filter(
        (u) =>
          u.id.toLowerCase().includes(q) ||
          u.email.toLowerCase().includes(q) ||
          u.fullName.toLowerCase().includes(q) ||
          u.countryCode.toLowerCase().includes(q)
      );
    }

    const allowedSortBy = new Set([
      'createdAt',
      'fullName',
      'email',
      'role',
      'status',
      'kycStatus',
      'countryCode',
    ]);
    const sortBy = params.sortBy && allowedSortBy.has(params.sortBy) ? params.sortBy : 'createdAt';
    const sortDir = params.sortDir === 'asc' ? 'asc' : 'desc';
    const dir = sortDir === 'asc' ? 1 : -1;

    const textSortValue = (u: UserRecord): string => {
      switch (sortBy) {
        case 'fullName':
          return u.fullName;
        case 'email':
          return u.email;
        case 'role':
          return u.role;
        case 'status':
          return u.status;
        case 'kycStatus':
          return u.kycStatus;
        case 'countryCode':
          return u.countryCode;
        default:
          return '';
      }
    };

    list = [...list].sort((a, b) => {
      if (sortBy === 'createdAt') {
        const aTime = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(a.createdAt).getTime();
        const bTime = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(b.createdAt).getTime();
        return (aTime - bTime) * dir;
      }
      const aVal = textSortValue(a).toLowerCase();
      const bVal = textSortValue(b).toLowerCase();
      if (aVal < bVal) return -1 * dir;
      if (aVal > bVal) return 1 * dir;
      return 0;
    });

    const total = list.length;
    const limit = Math.min(Math.max(params.limit || 50, 1), 100);
    const offset = Math.max(params.offset || 0, 0);
    const paginated = list.slice(offset, offset + limit).map((u) => this.sanitizeUser(u));

    return { total, limit, offset, users: paginated };
  }

  /**
   * Updates a user's account status (ACTIVE, SUSPENDED, LOCKED).
   * Audited, requires documented operational reason.
   */
  public async updateUserStatus(params: {
    actorUserId: string;
    actorRole: UserRole;
    targetUserId: string;
    newStatus: UserStatus;
    reason: string;
    correlationId?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<Omit<UserRecord, 'passwordHash' | 'transactionPinHash' | 'mfaSecret' | 'mfaRecoveryCodes'>> {
    await this.readyPromise;
    const allowed: UserRole[] = ['SUPPORT', 'ADMIN', 'SUPER_ADMIN'];
    if (!allowed.includes(params.actorRole)) {
      throw new Error('Access denied: Only Support, Admin, or Super Admin can modify account status.');
    }

    if (!params.reason || params.reason.trim().length < 5) {
      throw new Error('A documented operational reason of at least 5 characters is strictly required.');
    }

    const targetUser = this.usersById.get(params.targetUserId);
    if (!targetUser) {
      throw new Error(`Target user not found: ${params.targetUserId}`);
    }

    // Protection rule: SUPPORT cannot suspend/lock ADMIN or SUPER_ADMIN
    if (params.actorRole === 'SUPPORT' && (targetUser.role === 'ADMIN' || targetUser.role === 'SUPER_ADMIN')) {
      throw new Error('Access denied: Support role cannot alter status of Administrator accounts.');
    }

    // Protection rule: Cannot lock or suspend self
    if (params.actorUserId === params.targetUserId && params.newStatus !== 'ACTIVE') {
      throw new Error('Safety guard: You cannot suspend or lock your own active administrative account.');
    }

    const prevStatus = targetUser.status;
    targetUser.status = params.newStatus;
    await this.persistUserUpdate(targetUser);

    // LOCKED: force re-authentication so the lockout modal is shown on next login.
    // SUSPENDED: keep sessions so the customer stays signed in with a freeze notice.
    if (params.newStatus === 'LOCKED') {
      await this.revokeAllUserSessions(targetUser.id);
    }

    // Append to durable audit trail
    defaultAuditService.logAction({
      action: 'USER_STATUS_CHANGED',
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
      resourceType: 'USER',
      resourceId: targetUser.id,
      previousState: prevStatus,
      newState: params.newStatus,
      reason: params.reason.trim(),
      correlationId: params.correlationId,
      details: {
        targetEmail: targetUser.email,
        targetRole: targetUser.role,
      },
    });

    if (params.newStatus === 'SUSPENDED') {
      voidEmail(
        'account-suspended',
        defaultEmailService.sendAccountSuspendedEmail({
          to: targetUser.email,
          fullName: targetUser.fullName,
          reason: params.reason.trim(),
        }),
      );
    } else if (params.newStatus === 'LOCKED') {
      voidEmail(
        'account-locked',
        defaultEmailService.sendAccountLockedEmail({
          to: targetUser.email,
          fullName: targetUser.fullName,
          reason: params.reason.trim(),
        }),
      );
    } else if (
      params.newStatus === 'ACTIVE' &&
      (prevStatus === 'SUSPENDED' || prevStatus === 'LOCKED')
    ) {
      voidEmail(
        'account-restored',
        defaultEmailService.sendAccountRestoredEmail({
          to: targetUser.email,
          fullName: targetUser.fullName,
        }),
      );
    }

    return this.sanitizeUser(targetUser);
  }

  /**
   * Updates a user's role (CUSTOMER, SUPPORT, COMPLIANCE_REVIEWER, ADMIN, SUPER_ADMIN).
   * Strictly restricted to SUPER_ADMIN. Audited, requires documented operational reason.
   */
  public async updateUserRole(params: {
    actorUserId: string;
    actorRole: UserRole;
    targetUserId: string;
    newRole: UserRole;
    reason: string;
    correlationId?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<Omit<UserRecord, 'passwordHash' | 'transactionPinHash' | 'mfaSecret' | 'mfaRecoveryCodes'>> {
    await this.readyPromise;
    if (params.actorRole !== 'SUPER_ADMIN') {
      throw new Error('Access denied: Role modifications are strictly restricted to Super Administrators.');
    }

    if (!params.reason || params.reason.trim().length < 5) {
      throw new Error('A documented reason of at least 5 characters is strictly required for role modifications.');
    }

    const targetUser = this.usersById.get(params.targetUserId);
    if (!targetUser) {
      throw new Error(`Target user not found: ${params.targetUserId}`);
    }

    // Prevent demoting the last SUPER_ADMIN
    if (targetUser.role === 'SUPER_ADMIN' && params.newRole !== 'SUPER_ADMIN') {
      const superAdminCount = Array.from(this.usersById.values()).filter((u) => u.role === 'SUPER_ADMIN').length;
      if (superAdminCount <= 1) {
        throw new Error('Cannot demote the only remaining Super Administrator.');
      }
    }

    const prevRole = targetUser.role;
    targetUser.role = params.newRole;
    await this.persistUserUpdate(targetUser);

    // Log to durable audit trail
    defaultAuditService.logAction({
      action: 'USER_ROLE_CHANGED',
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
      resourceType: 'USER',
      resourceId: targetUser.id,
      previousState: prevRole,
      newState: params.newRole,
      reason: params.reason.trim(),
      correlationId: params.correlationId,
      details: {
        targetEmail: targetUser.email,
      },
    });

    voidEmail(
      'role-changed',
      defaultEmailService.sendRoleChangedEmail({
        to: targetUser.email,
        fullName: targetUser.fullName,
        newRole: params.newRole,
      }),
    );

    return this.sanitizeUser(targetUser);
  }

  /**
   * Permanently deletes a user account (prototype in-memory store).
   * Revokes sessions. Cannot delete self or the last SUPER_ADMIN.
   */
  public async deleteUser(params: {
    actorUserId: string;
    actorRole: UserRole;
    targetUserId: string;
    reason: string;
    correlationId?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<{ deletedUserId: string; email: string }> {
    await this.readyPromise;
    const allowed: UserRole[] = ['ADMIN', 'SUPER_ADMIN'];
    if (!allowed.includes(params.actorRole)) {
      throw new Error('Access denied: Only Admin or Super Admin can delete user accounts.');
    }

    if (!params.reason || params.reason.trim().length < 5) {
      throw new Error('A documented operational reason of at least 5 characters is strictly required.');
    }

    if (params.actorUserId === params.targetUserId) {
      throw new Error('Safety guard: You cannot delete your own administrative account.');
    }

    const targetUser = this.usersById.get(params.targetUserId);
    if (!targetUser) {
      throw new Error(`Target user not found: ${params.targetUserId}`);
    }

    if (params.actorRole === 'ADMIN' && (targetUser.role === 'ADMIN' || targetUser.role === 'SUPER_ADMIN')) {
      throw new Error('Access denied: Admin cannot delete Administrator accounts.');
    }

    if (targetUser.role === 'SUPER_ADMIN') {
      const superAdminCount = Array.from(this.usersById.values()).filter((u) => u.role === 'SUPER_ADMIN').length;
      if (superAdminCount <= 1) {
        throw new Error('Cannot delete the only remaining Super Administrator.');
      }
    }

    const email = targetUser.email;
    const fullName = targetUser.fullName;
    const role = targetUser.role;

    for (const session of this.sessionsByTokenHash.values()) {
      if (session.userId === targetUser.id) {
        session.isRevoked = true;
      }
    }
    for (const [hash, token] of this.resetTokensByHash.entries()) {
      if (token.userId === targetUser.id) {
        this.resetTokensByHash.delete(hash);
      }
    }

    await prisma.user.delete({ where: { id: targetUser.id } });

    this.usersByEmail.delete(email.toLowerCase());
    this.usersById.delete(targetUser.id);
    for (const [hash, session] of this.sessionsByTokenHash.entries()) {
      if (session.userId === params.targetUserId) {
        this.sessionsByTokenHash.delete(hash);
      }
    }

    defaultAuditService.logAction({
      action: 'USER_DELETED',
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
      resourceType: 'USER',
      resourceId: params.targetUserId,
      previousState: role,
      newState: 'DELETED',
      reason: params.reason.trim(),
      correlationId: params.correlationId,
      details: {
        targetEmail: email,
        targetRole: role,
        targetFullName: fullName,
      },
    });

    voidEmail(
      'account-deleted',
      defaultEmailService.sendAccountDeletedEmail({
        to: email,
        fullName,
      }),
    );

    return { deletedUserId: params.targetUserId, email };
  }
}

export const defaultAuthService = new AuthService();
