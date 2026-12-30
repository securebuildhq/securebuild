import { canonicalRegistry, createConnection, isPair, MissingConnection, validID } from '@/lib/externalimage/connections';
import { findServiceAccountWithValue } from '@/lib/team/service-account';

export async function POST(request: Request) {
  try {
    const token = request.headers.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const account = token && await findServiceAccountWithValue(token);
    if (!account) return new Response(null, { status: 401 });
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return Response.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }
    if (typeof body.registry !== 'string' || !body.registry.trim()) {
      return Response.json({ error: 'registry must be a non-empty string' }, { status: 400 });
    }
    if (body.connection_id !== undefined && !validID(body.connection_id)) {
      return Response.json({ error: 'connection_id must be a non-zero UUID' }, { status: 400 });
    }
    if (body.connection_id === undefined && body.credentials === undefined) {
      return Response.json({ error: 'credentials are required to create a connection' }, { status: 400 });
    }
    if (body.credentials !== undefined && !isPair(body.credentials)) {
      return Response.json({ error: 'credentials must contain a non-empty username and password without a type field' }, { status: 400 });
    }
    if (body.images !== undefined && (!Array.isArray(body.images) ||
        !body.images.every((image: unknown) => typeof image === 'string' && /^[^:]+:[^:]+$/.test(image)))) {
      return Response.json({ error: 'images must be an array of repository:tag strings' }, { status: 400 });
    }
    const id = await createConnection(account.teamId, canonicalRegistry(body.registry), body.credentials, body.images ?? [], body.connection_id);
    return Response.json({ connection_id: id }, { status: 201 });
  } catch (err) {
    return new Response(null, { status: err instanceof MissingConnection ? 404 : 500 });
  }
}
