// Cloudflare Pages Function: every /api/* request lands here (same origin as
// the game). Logic lives in server/app.ts.
import { handle, type Env } from '../../server/app';

export const onRequest: PagesFunction<Env> = (ctx) => handle(ctx.request, ctx.env);
