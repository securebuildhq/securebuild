import { canonicalRegistry, createConnection, isPair, MissingConnection, validID } from '@/lib/externalimage/connections';
import { findServiceAccountWithValue } from '@/lib/team/service-account';

export async function POST(request: Request) {
  try {
    const token = request.headers.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const account = token && await findServiceAccountWithValue(token);
    if (!account) return new Response(null, { status: 401 });
    const body = await request.json().catch(() => null);
    if (!body || typeof body.registry !== 'string' || !body.registry.trim() ||
        ((!body.connection_id || body.credentials !== undefined) && !isPair(body.credentials)) ||
        (body.connection_id !== undefined && !validID(body.connection_id)) ||
        (body.images !== undefined && (!Array.isArray(body.images) ||
          !body.images.every((r: unknown) => typeof r === 'string' && /^[^:]+:[^:]+$/.test(r))))) return new Response(null, { status: 400 });
    const id = await createConnection(account.teamId, canonicalRegistry(body.registry), body.credentials, body.images ?? [], body.connection_id);
    return Response.json({ connection_id: id }, { status: 201 });
  } catch (err) {
    return new Response(null, { status: err instanceof MissingConnection ? 404 : 500 });
  }
}
