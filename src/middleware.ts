import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { verifyJWT, signJWT, signEphemeralJWT } from '@/lib/auth';

const protectedRoutes = ['/home'];

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Chỉ bảo vệ route page
  const isProtected = protectedRoutes.some((route) => pathname.startsWith(route));
  if (!isProtected) {
    // Nếu đã login mà vào "/" -> đá sang /home
    if (pathname === '/') {
      const token = request.cookies.get('session_token')?.value;
      if (token && (await verifyJWT(token))) {
        return NextResponse.redirect(new URL('/home', request.url));
      }
    }
    return NextResponse.next();
  }

  // ===== protected (/home...) =====
  const token = request.cookies.get('session_token')?.value;
  if (token && (await verifyJWT(token))) return NextResponse.next();

  // Thử refresh
  const refresh = request.cookies.get('refresh_token')?.value || '';
  if (refresh) {
    const payload = await verifyJWT(refresh);
    if (payload && payload['purpose'] === 'refresh') {
      const ua = request.headers.get('user-agent') || '';
      const al = request.headers.get('accept-language') || '';
      const enc = new TextEncoder();
      const data = enc.encode(`${ua}|${al}`);
      const digest = await crypto.subtle.digest('SHA-256', data);
      const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');

      const tfp = typeof payload['fp'] === 'string' ? (payload['fp'] as string) : '';
      const userId = typeof payload['sub'] === 'string' ? (payload['sub'] as string) : '';
      const username = typeof payload['username'] === 'string' ? (payload['username'] as string) : '';
      const name = typeof payload['name'] === 'string' ? (payload['name'] as string) : '';

      if (userId && tfp && tfp === hex) {
        const sidCookie = request.cookies.get('sid')?.value || ''; // ✅ lấy sid hiện có
        const accessToken = await signJWT({ _id: userId, username, name, fp: hex, sid: sidCookie || undefined });

        const res = NextResponse.next();
        res.cookies.set('session_token', accessToken, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          path: '/',
          sameSite: 'lax',
          maxAge: 30 * 24 * 3600,
        });

        const rotateRefresh = await signEphemeralJWT(
          { purpose: 'refresh', sub: userId, username, name, fp: hex, aud: 'chat' },
          3650 * 24 * 3600,
        );

        res.cookies.set('refresh_token', rotateRefresh, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          path: '/',
          sameSite: 'lax',
          maxAge: 3650 * 24 * 3600,
        });

        return res;
      }
    }
  }

  return NextResponse.redirect(new URL('/', request.url));
}

export const config = {
  matcher: ['/', '/home/:path*'], 
};
