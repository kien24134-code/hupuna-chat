import type { NextRequest } from 'next/server';
import { verifyJWT } from '@/lib/auth';
import { getSession, fingerprintFromHeaders, touchSession } from '@/lib/session';

type Payload = { _id?: string; fp?: string; sid?: string; [k: string]: unknown };

export async function requireAuth(req: NextRequest) {
  const token = req.cookies.get('session_token')?.value || '';
  const raw = await verifyJWT(token);
  if (!raw || typeof raw !== 'object') return null;
  const payload = raw as Payload;

  const userId = typeof payload._id === 'string' ? payload._id : '';
  const tfp = typeof payload.fp === 'string' ? payload.fp : '';
  if (!userId || !tfp) return null;

  const fp = fingerprintFromHeaders({
    'user-agent': req.headers.get('user-agent') || '',
    'accept-language': req.headers.get('accept-language') || '',
  });
  if (tfp !== fp) return null;

  const sidFromToken = typeof payload.sid === 'string' ? payload.sid : '';
  const sidFromCookie = req.cookies.get('sid')?.value || '';
  const sid = sidFromToken || sidFromCookie;
  if (!sid) return null;

  const session = await getSession(sid);
  if (!session) return null;

  await touchSession(sid);
  return { userId, sid };
}
