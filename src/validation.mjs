// 输入校验与身份约束。所有业务错误都带稳定 code，便于 HTTP 层和测试断言。

import { fail } from './errors.mjs';
import { parseInstant } from './time.mjs';

export const ACTOR_ROLES = new Set([
  'station',
  'rider',
  'reviewer',
  'cashier',
  'finance',
  'platform',
]);

export function requireActor(actor) {
  if (!actor || typeof actor !== 'object') fail('unauthorized', '缺少操作人身份', 401);
  if (!ACTOR_ROLES.has(actor.role)) fail('forbidden_role', `未知角色：${actor.role}`, 403);
  if (typeof actor.id !== 'string' || !actor.id.trim()) {
    fail('unauthorized', '缺少操作人编号', 401);
  }
  return actor;
}

export function requireRole(actor, roles) {
  requireActor(actor);
  if (!roles.includes(actor.role)) {
    fail('forbidden', `角色 ${actor.role} 无权执行该操作`, 403);
  }
  return actor;
}

/** 站点只能上传/更正自己的流水。 */
export function requireStation(actor, site) {
  requireRole(actor, ['station']);
  if (actor.id !== site) {
    fail('forbidden', `站点 ${actor.id} 不能操作站点 ${site} 的流水`, 403);
  }
  return actor;
}

export function text(value, field, { required = true } = {}) {
  if (value === undefined || value === null) {
    if (!required) return null;
    fail('invalid_' + field, `${field} 不能为空`, 422);
  }
  if (typeof value !== 'string' || !value.trim()) {
    fail('invalid_' + field, `${field} 必须是非空字符串`, 422);
  }
  return value.trim();
}

export function optionalText(value, field) {
  return value === undefined || value === null ? null : text(value, field);
}

export function positiveInt(value, field) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    fail('invalid_' + field, `${field} 必须是正整数`, 422);
  }
  return value;
}

export function nonNegativeInt(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail('invalid_' + field, `${field} 必须是非负整数分`, 422);
  }
  return value;
}

export function boolean(value, field) {
  if (typeof value !== 'boolean') fail('invalid_' + field, `${field} 必须是布尔值`, 422);
  return value;
}

export function isoInstant(value, field) {
  try {
    return parseInstant(value, field);
  } catch (error) {
    fail('invalid_' + field, error.message, 422);
  }
}
