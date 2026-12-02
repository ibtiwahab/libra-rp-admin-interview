import type { Request } from 'express';
import type { z } from 'zod';
import { Attempt, AuditLog, Evaluation, User } from '../models';
import { hashPassword, passwordPolicyError } from '../security/password';
import { revokeAllSessions } from '../security/sessions';
import { generatePassword } from '../utils/crypto';
import { MANAGEABLE_CURATOR_ROLES, type AdminRole } from '../config/constants';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors';
import { escapeRegex, paged } from '../utils/pagination';
import type { createCuratorSchema, listCuratorsSchema, updateCuratorSchema } from '../validators/admin';
import { audit } from './logService';

type CreateInput = z.infer<typeof createCuratorSchema>;
type UpdateInput = z.infer<typeof updateCuratorSchema>;

/**
 * Every query is pinned to the curator roles the caller may manage, so Head Admin accounts can never
 * be targeted here, and a Chief Support Curator can only reach Support Curators (never other Chiefs
 * or their own account).
 */
function scope(req: Request) {
  return { role: { $in: [...MANAGEABLE_CURATOR_ROLES[req.admin!.user.role as AdminRole]] } };
}

function curatorDto(u: any, stats?: { evaluated: number }) {
  return {
    id: String(u._id),
    username: u.username,
    fullName: u.fullName,
    discordUsername: u.discordUsername,
    email: u.email,
    role: u.role,
    status: u.status,
    mfaEnabled: Boolean(u.mfa?.enabled),
    lastLoginAt: u.lastLoginAt,
    createdAt: u.createdAt,
    removedAt: u.removedAt,
    createdBy: u.createdBy?.fullName ?? null,
    interviewsEvaluated: stats?.evaluated ?? 0,
  };
}

async function evaluationCounts(ids: unknown[]) {
  const rows = await Evaluation.aggregate<{ _id: unknown; attempts: unknown[] }>([
    { $match: { evaluatorId: { $in: ids } } },
    { $group: { _id: '$evaluatorId', attempts: { $addToSet: '$attemptId' } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.attempts.length]));
}

export async function listCurators(req: Request, input: z.infer<typeof listCuratorsSchema>) {
  const filter: Record<string, unknown> = { ...scope(req) };
  if (input.includeRemoved !== 'true') filter.status = { $ne: 'REMOVED' };
  if (input.search) {
    const rx = new RegExp(escapeRegex(input.search), 'i');
    filter.$or = [{ fullName: rx }, { username: rx }, { discordUsername: rx }];
  }
  const [items, total] = await Promise.all([
    User.find(filter).sort({ createdAt: -1 }).skip((input.page - 1) * input.limit).limit(input.limit).populate('createdBy', 'fullName').lean(),
    User.countDocuments(filter),
  ]);
  const counts = await evaluationCounts(items.map((u) => u._id));
  return paged(items.map((u) => curatorDto(u, { evaluated: counts.get(String(u._id)) ?? 0 })), total, input);
}

export async function getCurator(req: Request, id: string) {
  const u = await User.findOne({ _id: id, ...scope(req) }).populate('createdBy', 'fullName').lean();
  if (!u) throw notFound('Support Curator not found');
  const [counts, recentActions, recentEvaluations] = await Promise.all([
    evaluationCounts([u._id]),
    AuditLog.find({ actorId: u._id }).sort({ createdAt: -1 }).limit(25).lean(),
    Attempt.find({ evaluatedBy: u._id }, { candidateSnapshot: 1, interviewSnapshot: 1, result: 1, evaluatedAt: 1, scoring: 1, referenceCode: 1 }).sort({ evaluatedAt: -1 }).limit(10).lean(),
  ]);
  return {
    ...curatorDto(u, { evaluated: counts.get(String(u._id)) ?? 0 }),
    recentActions: recentActions.map((a) => ({ id: String(a._id), action: a.action, targetLabel: a.targetLabel, targetType: a.targetType, createdAt: a.createdAt })),
    recentEvaluations: recentEvaluations.map((a) => ({
      id: String(a._id),
      candidate: a.candidateSnapshot.fullName,
      candidateCode: a.candidateSnapshot.candidateCode,
      interview: a.interviewSnapshot.title,
      result: a.result,
      percentage: a.scoring?.percentage ?? null,
      evaluatedAt: a.evaluatedAt,
    })),
  };
}

export async function createCurator(req: Request, input: CreateInput) {
  if (!MANAGEABLE_CURATOR_ROLES[req.admin!.user.role as AdminRole].includes(input.role)) {
    throw forbidden('You cannot create accounts with that role', 'ROLE_FORBIDDEN');
  }
  if (await User.exists({ username: input.username })) throw conflict('That username is already taken', 'USERNAME_TAKEN');
  let password: string;
  let generated = false;
  if (input.password && !input.generatePassword) {
    const err = passwordPolicyError(input.password);
    if (err) throw badRequest(err, 'WEAK_PASSWORD');
    password = input.password;
  } else {
    password = generatePassword();
    generated = true;
  }
  const u = await User.create({
    username: input.username,
    fullName: input.fullName,
    discordUsername: input.discordUsername,
    email: input.email,
    role: input.role,
    status: input.status,
    passwordHash: await hashPassword(password),
    mustChangePassword: generated,
    createdBy: req.admin!.user._id,
  });
  await audit(req, { action: 'CURATOR_CREATED', targetType: 'User', targetId: u._id, targetLabel: `${u.fullName} (@${u.username})`, details: { status: u.status, role: u.role } });
  return { curator: curatorDto(u.toObject()), credentials: generated ? { username: u.username, password } : null };
}

export async function updateCurator(req: Request, id: string, input: UpdateInput) {
  const u = await User.findOne({ _id: id, ...scope(req) });
  if (!u) throw notFound('Support Curator not found');
  if (u.status === 'REMOVED') throw badRequest('Removed curators cannot be modified', 'CURATOR_REMOVED');
  // Only roles the caller may manage can be assigned, so a Chief can never promote anyone to Chief.
  if (input.role && !MANAGEABLE_CURATOR_ROLES[req.admin!.user.role as AdminRole].includes(input.role)) {
    throw forbidden('You cannot assign that role', 'ROLE_FORBIDDEN');
  }

  const set: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (v !== undefined) set[k] = v;
  await User.updateOne({ _id: u._id, ...scope(req) }, { $set: set });

  if (input.role && input.role !== u.role) {
    // Sessions carry the role they were issued with; sign the account out so it picks up the new one.
    await revokeAllSessions('ADMIN', u._id, 'ROLE_CHANGED');
    await audit(req, { action: 'CURATOR_ROLE_CHANGED', targetType: 'User', targetId: u._id, targetLabel: `${u.fullName} (@${u.username})`, details: { from: u.role, to: input.role } });
  }
  if (input.status && input.status !== u.status) {
    if (input.status === 'DISABLED') await revokeAllSessions('ADMIN', u._id, 'ACCOUNT_DISABLED');
    await audit(req, { action: input.status === 'DISABLED' ? 'CURATOR_DISABLED' : 'CURATOR_REACTIVATED', targetType: 'User', targetId: u._id, targetLabel: `${u.fullName} (@${u.username})` });
  }
  const other = Object.keys(input).filter((k) => k !== 'status' && k !== 'role');
  if (other.length) await audit(req, { action: 'CURATOR_UPDATED', targetType: 'User', targetId: u._id, targetLabel: `${u.fullName} (@${u.username})`, details: { fields: other } });
  return getCurator(req, id);
}

/**
 * Removal is a soft delete: access is revoked immediately, but the account document remains so
 * that evaluations, audit entries and other historical references stay intact.
 */
export async function removeCurator(req: Request, id: string) {
  const u = await User.findOne({ _id: id, ...scope(req) });
  if (!u) throw notFound('Support Curator not found');
  if (u.status === 'REMOVED') return;
  await User.updateOne({ _id: u._id, ...scope(req) }, { $set: { status: 'REMOVED', removedAt: new Date(), removedBy: req.admin!.user._id, 'mfa.enabled': false, 'mfa.secretEnc': null } });
  const revoked = await revokeAllSessions('ADMIN', u._id, 'CURATOR_REMOVED');
  await audit(req, { action: 'CURATOR_REMOVED', targetType: 'User', targetId: u._id, targetLabel: `${u.fullName} (@${u.username})`, details: { sessionsRevoked: revoked } });
}

export async function resetCuratorPassword(req: Request, id: string) {
  const u = await User.findOne({ _id: id, ...scope(req) });
  if (!u) throw notFound('Support Curator not found');
  if (u.status === 'REMOVED') throw badRequest('Removed curators cannot be modified', 'CURATOR_REMOVED');
  const password = generatePassword();
  await User.updateOne({ _id: u._id, ...scope(req) }, { $set: { passwordHash: await hashPassword(password), mustChangePassword: true, failedLoginAttempts: 0, lockUntil: null, passwordChangedAt: new Date() } });
  await revokeAllSessions('ADMIN', u._id, 'PASSWORD_RESET');
  await audit(req, { action: 'CURATOR_PASSWORD_RESET', targetType: 'User', targetId: u._id, targetLabel: `${u.fullName} (@${u.username})` });
  return { username: u.username, password };
}
