// Função da Vercel: todas as rotas /api/* chegam aqui (ver vercel.json).
import { handle } from '../lib/app.js';

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
export const PATCH = handle;
