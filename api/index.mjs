import { handleApi } from '../lib/api.mjs';

export async function GET(request) {
  return handleApi(request);
}

export async function POST(request) {
  return handleApi(request);
}

export async function OPTIONS(request) {
  return handleApi(request);
}
