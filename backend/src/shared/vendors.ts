/**
 * Clients for the outside world. Each is an interface so the service code is
 * the same whether it talks to the simulators over HTTP or to an in-process fake.
 */
export type GatewayStatus = 'pending' | 'succeeded' | 'failed' | 'unknown';

export interface PaymentGateway {
  /** Ask the gateway to collect. May throw on timeout; the attempt stays pending. */
  initiate(ref: string, amountPaise: number, callbackUrl: string): Promise<{ checkoutUrl: string }>;
  status(ref: string): Promise<GatewayStatus>;
  /** Idempotent on `idempotencyKey`: the gateway pays out at most once per key. */
  refund(idempotencyKey: string, ref: string, amountPaise: number): Promise<{ refundRef: string }>;
}

export interface MessageVendor {
  /** Idempotent on `clientRef`: the vendor never sends the same ref twice. */
  send(clientRef: string, to: string, text: string): Promise<{ vendorId: string }>;
}

async function call(url: string, init: RequestInit & { timeoutMs?: number } = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 5000), headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`${url} -> ${res.status} ${JSON.stringify(body)}`) as Error & { status: number };
    err.status = res.status;
    throw err;
  }
  return body;
}

export function httpGateway(base: string): PaymentGateway {
  return {
    initiate: (ref, amountPaise, callbackUrl) => call(`${base}/payments`, { method: 'POST', body: JSON.stringify({ ref, amountPaise, callbackUrl }) }),
    status: async (ref) => (await call(`${base}/payments/${ref}`)).status,
    refund: (idempotencyKey, ref, amountPaise) => call(`${base}/refunds`, { method: 'POST', body: JSON.stringify({ idempotencyKey, ref, amountPaise }) }),
  };
}

export function httpMessageVendor(base: string): MessageVendor {
  return { send: (clientRef, to, text) => call(`${base}/messages`, { method: 'POST', body: JSON.stringify({ clientRef, to, text }) }) };
}
