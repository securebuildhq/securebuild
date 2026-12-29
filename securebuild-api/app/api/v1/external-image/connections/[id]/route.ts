import { deleteConnection, isPair, rotateConnection, validID } from '@/lib/externalimage/connections';
import { findServiceAccountWithValue } from '@/lib/team/service-account';

type Context = { params: Promise<{ id: string }> };
async function mutate(request: Request, context: Context) {
  try {
    const token = request.headers.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const account = token && await findServiceAccountWithValue(token);
    if (!account) return new Response(null, { status: 401 });
    const { id } = await context.params;
    if (!validID(id)) return new Response(null, { status: 400 });
    if (request.method === 'DELETE') {
      return new Response(null, { status: await deleteConnection(account.teamId, id) ? 204 : 404 });
    }
    const body = await request.json().catch(() => null);
    if (!isPair(body?.credentials)) return new Response(null, { status: 400 });
    return new Response(null, { status: await rotateConnection(account.teamId, id, body.credentials) ? 204 : 404 });
  } catch {
    return new Response(null, { status: 500 });
  }
}

export { mutate as PATCH, mutate as DELETE };
