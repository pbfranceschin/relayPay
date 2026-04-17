import { randomUUID } from "crypto";

const MP_BASE_URL = "https://api.mercadopago.com";

// ── Types ───────────────────────────────────────────────────────

export interface PixPayoutRequest {
  accessToken: string;
  amount: number;
  pixKeyType: "CPF" | "EMAIL" | "PHONE" | "EVP";
  pixKeyValue: string;
  ownerIdType?: string;
  ownerIdNumber?: string;
  externalReference: string;
  testMode?: boolean;
}

export interface PixPayoutResponse {
  id: string;
  status: string;
  externalReference: string;
  createdDate: string;
  transaction: {
    totalAmount: number;
    paidAmount: number;
    to: {
      amount: number;
      originId: string | null;
      ownerIdType: string;
      ownerIdNumber: string;
    };
  };
  raw: Record<string, unknown>;
}

export interface TransactionStatusResponse {
  id: string;
  status: string;
  externalReference: string;
  createdDate: string;
  lastUpdatedDate: string;
  transaction: {
    totalAmount: number;
    paidAmount: number;
    to: {
      amount: number;
      originId: string | null;
      ownerIdType: string;
      ownerIdNumber: string;
    };
  };
  raw: Record<string, unknown>;
}

// ── Helpers ─────────────────────────────────────────────────────

function parsePayoutResponse(raw: any): PixPayoutResponse {
  const toAccount = raw.transaction?.to?.accounts?.[0] ?? {};
  return {
    id: raw.id,
    status: raw.status,
    externalReference: raw.external_reference,
    createdDate: raw.created_date,
    transaction: {
      totalAmount: Number(raw.transaction?.total_amount ?? 0),
      paidAmount: Number(raw.transaction?.paid_amount ?? 0),
      to: {
        amount: Number(toAccount.amount ?? 0),
        originId: toAccount.origin_id ?? null,
        ownerIdType: toAccount.owner?.identification?.type ?? "",
        ownerIdNumber: toAccount.owner?.identification?.number ?? "",
      },
    },
    raw,
  };
}

function parseStatusResponse(raw: any): TransactionStatusResponse {
  const parsed = parsePayoutResponse(raw) as TransactionStatusResponse;
  parsed.lastUpdatedDate = raw.last_updated_date;
  return parsed;
}

// ── API functions ───────────────────────────────────────────────

/**
 * Send a PIX payout via MercadoPago's Payouts API.
 *
 * POST https://api.mercadopago.com/v1/transaction-intents/process
 *
 * Uses X-Test-Token: true when testMode is enabled (sandbox).
 */
export async function sendPixPayout(req: PixPayoutRequest): Promise<PixPayoutResponse> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${req.accessToken}`,
    "X-Idempotency-Key": randomUUID(),
    "X-signature": "true",
    "X-Enforce-Signature": "false",
  };

  if (req.testMode !== false) {
    headers["X-Test-Token"] = "true";
  }

  const ownerIdType = req.ownerIdType ?? req.pixKeyType;
  const ownerIdNumber = req.ownerIdNumber ?? req.pixKeyValue;

  const body = {
    external_reference: req.externalReference,
    point_of_interaction: { type: "PSP_TRANSFER" },
    transaction: {
      from: {
        accounts: [{ amount: req.amount }],
      },
      to: {
        accounts: [{
          type: "current",
          amount: req.amount,
          chave: {
            type: req.pixKeyType,
            value: req.pixKeyValue,
          },
          owner: {
            identification: {
              type: ownerIdType,
              number: ownerIdNumber,
            },
          },
        }],
      },
      total_amount: req.amount,
    },
  };

  const res = await fetch(`${MP_BASE_URL}/v1/transaction-intents/process`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  const raw = await res.json() as any;

  if (!res.ok) {
    throw new Error(
      `MercadoPago POST /v1/transaction-intents/process failed (${res.status}): ` +
      JSON.stringify(raw)
    );
  }

  return parsePayoutResponse(raw);
}

/**
 * Check the status of a payout transaction.
 *
 * GET https://api.mercadopago.com/v1/transaction-intents/{id}
 *
 * This is the endpoint the TLSNotary prover will attest.
 */
export async function getTransactionStatus(
  accessToken: string,
  transactionId: string,
  testMode = true,
): Promise<TransactionStatusResponse> {
  const headers: Record<string, string> = {
    "Authorization": `Bearer ${accessToken}`,
  };

  if (testMode) {
    headers["X-Test-Token"] = "true";
  }

  const res = await fetch(`${MP_BASE_URL}/v1/transaction-intents/${transactionId}`, {
    method: "GET",
    headers,
  });

  const raw = await res.json() as any;

  if (!res.ok) {
    throw new Error(
      `MercadoPago GET /v1/transaction-intents/${transactionId} failed (${res.status}): ` +
      JSON.stringify(raw)
    );
  }

  return parseStatusResponse(raw);
}

export interface WaitForPayoutOpts {
  testMode?: boolean;
  /** Max wait before giving up (default: 60s test, 15m production). */
  timeoutMs?: number;
  pollIntervalMs?: number;
  /**
   * Production only: if still `processed` when timeout hits, return anyway
   * instead of throwing. Default false — use only for debugging; real PIX
   * usually moves to `approved` after bank confirmation.
   */
  acceptProcessedOnTimeout?: boolean;
}

/**
 * Poll until the payout reaches a terminal status or timeout.
 *
 * - **Test mode** (`testMode: true`): MercadoPago sandbox often stays on
 *   `processed` with `paid_amount: 0`; we accept the first `processed`
 *   response so the rest of the stack can be exercised.
 * - **Production** (`testMode: false`): we keep polling until `approved` or a
 *   failure terminal state (`failed`, `refunded`, `expired`). `processed` is
 *   treated as in-flight, not final.
 */
export async function waitForPayoutSettlement(
  accessToken: string,
  transactionId: string,
  opts?: WaitForPayoutOpts,
): Promise<TransactionStatusResponse> {
  const testMode = opts?.testMode ?? true;
  const defaultTimeout = testMode ? 60_000 : 15 * 60_000;
  const timeoutMs = opts?.timeoutMs ?? defaultTimeout;
  const pollIntervalMs = opts?.pollIntervalMs ?? 3_000;
  const acceptProcessedOnTimeout = opts?.acceptProcessedOnTimeout ?? false;

  const failureTerminals = new Set(["failed", "refunded", "expired"]);

  const deadline = Date.now() + timeoutMs;
  let lastStatus: TransactionStatusResponse | undefined;

  while (Date.now() < deadline) {
    const status = await getTransactionStatus(accessToken, transactionId, testMode);
    lastStatus = status;

    if (failureTerminals.has(status.status)) {
      return status;
    }

    if (status.status === "approved") {
      return status;
    }

    // Sandbox / test: `processed` is often the final observable state.
    if (testMode && status.status === "processed") {
      return status;
    }

    // Production: `processed` means "accepted for processing", not settled — keep polling.
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  // Best-effort final refresh; preserve the timeout error if this call fails.
  try {
    lastStatus = await getTransactionStatus(accessToken, transactionId, testMode);
  } catch (err) {
    console.warn(
      `[mercadopago] Post-timeout status refresh failed for ${transactionId}: ` +
        (err instanceof Error ? err.message : String(err))
    );
  }

  if (
    !testMode &&
    lastStatus?.status === "processed" &&
    acceptProcessedOnTimeout
  ) {
    return lastStatus;
  }

  const lastStatusLabel = lastStatus?.status ?? "unknown";
  throw new Error(
    `Payout ${transactionId} did not reach a final status within ${timeoutMs}ms ` +
      `(last status: ${lastStatusLabel}). For real PIX, increase MERCADO_PAGO_POLL_TIMEOUT_MS or wait for bank confirmation.`
  );
}

/**
 * The MercadoPago API host -- used by the TLSNotary prover to know
 * which TLS server to connect to.
 */
export const MERCADOPAGO_API_HOST = "api.mercadopago.com";

/**
 * Build the GET URL path for a transaction intent.
 * Used by the TLSNotary prover.
 */
export function transactionIntentPath(id: string): string {
  return `/v1/transaction-intents/${id}`;
}
