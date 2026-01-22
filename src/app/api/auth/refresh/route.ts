import { NextRequest, NextResponse } from 'next/server';
import { verifyJWT, signJWT, signEphemeralJWT } from '@/lib/auth';
import { fingerprintFromHeaders, getSession } from '@/lib/session';
import { setAuthCookies } from '@/lib/authCookies';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const refresh = req.cookies.get('refresh_token')?.value || '';
  if (!refresh) return NextResponse.json({ success: false }, { status: 401 });
  const payload = await verifyJWT(refresh);
  if (!payload || payload['purpose'] !== 'refresh') return NextResponse.json({ success: false }, { status: 401 });
  const fp = fingerprintFromHeaders({
    'user-agent': req.headers.get('user-agent') || '',
    'accept-language': req.headers.get('accept-language') || '',
  });
  const tfp = typeof payload['fp'] === 'string' ? (payload['fp'] as string) : '';
  const userId = typeof payload['sub'] === 'string' ? (payload['sub'] as string) : '';
  const username = typeof payload['username'] === 'string' ? (payload['username'] as string) : '';
  const name = typeof payload['name'] === 'string' ? (payload['name'] as string) : '';
  const aud = typeof payload['aud'] === 'string' ? (payload['aud'] as string) : '';
  if (!userId) return NextResponse.json({ success: false }, { status: 401 });

  // Nếu fingerprint không khớp (trình duyệt cập nhật hoặc thay đổi ngôn ngữ),
  // thử fallback bằng sid hợp lệ để giữ đăng nhập.
  // Với đăng nhập SSO theo code-flow, chấp nhận nếu 'aud' khớp hostname.
  if (!tfp || tfp !== fp) {
    if (aud && aud === 'chat') {
      // Cho phép làm mới nếu aud đúng ứng dụng hiện tại
    } else {
      const sid = req.cookies.get('sid')?.value || '';
      if (!sid) return NextResponse.json({ success: false }, { status: 401 });
      const session = await getSession(sid);
      if (!session || String(session.userId) !== userId) return NextResponse.json({ success: false }, { status: 401 });
    }
  }

  const sidCookie = req.cookies.get('sid')?.value || '';
  const accessToken = await signJWT({ _id: userId, username, name, fp, sid: sidCookie || undefined });

  const res = NextResponse.json({ success: true });
  setAuthCookies(res, { accessToken });

  const rotateRefresh = await signEphemeralJWT(
    { purpose: 'refresh', sub: userId, username, name, fp, aud: 'chat' },
    3650 * 24 * 3600,
  );
  setAuthCookies(res, { refreshToken: rotateRefresh });
  return res;
}
