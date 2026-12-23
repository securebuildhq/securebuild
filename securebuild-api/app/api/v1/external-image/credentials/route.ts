import { rotateExternalImageCredentials } from '@/lib/externalimage/rotate-credentials';
import { findServiceAccountWithValue } from '@/lib/team/service-account';

type CredentialPair = { username: string; password: string };

function isPair(value: unknown): value is CredentialPair {
  if (!value || typeof value !== 'object') return false;
  return 'username' in value && typeof value.username === 'string' && value.username.length > 0 &&
    'password' in value && typeof value.password === 'string' && value.password.length > 0;
}

export async function PATCH(request: Request) {
  try {
    const token = request.headers.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const account = token && await findServiceAccountWithValue(token);
    if (!account) return new Response(null, { status: 401 });

    const body = await request.json().catch(() => null);
    if (typeof body?.registry !== 'string' || !body.registry.trim() ||
        !isPair(body.previous) || !isPair(body.credentials)) {
      return new Response('Expected a registry and complete credential pairs', { status: 400 });
    }
    await rotateExternalImageCredentials(account.teamId, body.registry, body.previous, body.credentials);
    return new Response(null, { status: 204 });
  } catch {
    console.error('SecureBuild registry credential update failed');
    return new Response(null, { status: 500 });
  }
}
