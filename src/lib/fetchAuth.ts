export async function fetchAuth(input: RequestInfo | URL, init?: RequestInit) {
  const res = await fetch(input, init);

  if (res.status === 401) {
    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem('auth');
      } catch {}

      window.location.href = '/'; 
    }
    throw new Error('Unauthorized');
  }

  return res;
}
