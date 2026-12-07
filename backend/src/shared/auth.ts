import jwt from 'jsonwebtoken';
import type { Request, Response, NextFunction } from 'express';
import { HttpError } from './http.js';

export type Role = 'candidate' | 'admin' | 'controller' | 'finance' | 'expert' | 'reviewer' | 'hub' | 'department' | 'helpdesk' | 'centre';

export interface Principal {
  sub: string;
  role: Role;
  applicantId?: string;
  departmentId?: string;
  hubId?: string;
  centreId?: string;
}

const secret = () => process.env.JWT_SECRET ?? 'dev-only-secret-change-me';

export function signToken(p: Principal, ttl = '12h'): string {
  return jwt.sign(p, secret(), { expiresIn: ttl as any });
}

export function verifyToken(token: string): Principal {
  return jwt.verify(token, secret()) as Principal;
}

declare module 'express-serve-static-core' {
  interface Request { principal?: Principal }
}

/** Require one of `roles`. 'admin' is always allowed for staff-only routes. */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const h = req.header('authorization');
    if (!h?.startsWith('Bearer ')) return next(new HttpError(401, 'missing bearer token'));
    let p: Principal;
    try { p = verifyToken(h.slice(7)); } catch { return next(new HttpError(401, 'invalid token')); }
    if (!roles.includes(p.role) && !(p.role === 'admin' && !roles.includes('candidate'))) {
      return next(new HttpError(403, `role ${p.role} not allowed`));
    }
    req.principal = p;
    next();
  };
}

/** Invariant 10: a candidate may only touch their own applicant id. */
export function assertSelf(req: Request, applicantId: string) {
  const p = req.principal!;
  if (p.role === 'candidate' && p.applicantId !== applicantId) throw new HttpError(403, 'not your record');
}
