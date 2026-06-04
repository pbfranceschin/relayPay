import { randomUUID } from "crypto";
import { PayoutProvider, PayoutRequest, PayoutResult, PayoutStatusResult, WaitOpts } from "./types";

export const MERCADOPAGO_API_HOST = "api.mercadopago.com";
const MP_BASE_URL = "https://api.mercadopago.com";

// ── Internal types ───────────────────────────────────────────────

interface PixPayoutRequest {
  accessToken: string;
  amount: number;
  pixKeyType: "CPF" | "EMAIL" | "PHONE" | "EVP";
  pixKeyValue: string;
  ownerIdType?: string;
  ownerIdNumber?: string;
  externalReference: string;
  testMode?: boolean;
}

interface PixPayoutResponse {
  id: string;
  status: string;
  raw: Record<string, unknown>;
}

interface TransactionStatusResponse {
  id: string;
  status: string;
  raw: Record<string, unknown>;
}

// ── Internal helpers ─────────────────────────────────────────────

function parsePayoutResponse(raw: any): PixPayoutResponse {
  return { id: raw.id, status: raw.status, raw };
}

function parseStatusResponse(raw: any): TransactionStatusResponse {
  return { id: raw.id, status: raw.status, raw };
}

async function sendPixPayout(req: PixPayoutRequest): Promise<PixPayoutResponse> {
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
      from: { accounts: [{ amount: req.amount }] },
      to: {
        accounts: [{
          type: "current",
          amount: req.amount,
          chave: { type: req.pixKeyType, value: req.pixKeyValue },
          owner: {
            identification: { type: ownerIdType, number: ownerIdNumber },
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

async function getTransactionStatus(
  accessToken: string,
  transactionId: string,
  testMode = true,
): Promise<TransactionStatusResponse> {
  const headers: Record<string, string> = { "Authorization": `Bearer ${accessToken}` };
  if (testMode) headers["X-Test-Token"] = "true";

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

interface WaitForPayoutOpts {
  testMode?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  acceptProcessedOnTimeout?: boolean;
}

async function waitForPayoutSettlement(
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

    if (failureTerminals.has(status.status) || status.status === "approved") {
      return status;
    }
    if (testMode && status.status === "processed") {
      return status;
    }

    await new Promise<void>((r) => setTimeout(r, pollIntervalMs));
  }

  try {
    lastStatus = await getTransactionStatus(accessToken, transactionId, testMode);
  } catch (err) {
    console.warn(
      `[mercadopago] Post-timeout status refresh failed for ${transactionId}: ` +
        (err instanceof Error ? err.message : String(err))
    );
  }

  if (!testMode && lastStatus?.status === "processed" && acceptProcessedOnTimeout) {
    return lastStatus;
  }

  const lastStatusLabel = lastStatus?.status ?? "unknown";
  throw new Error(
    `Payout ${transactionId} did not reach a final status within ${timeoutMs}ms ` +
      `(last status: ${lastStatusLabel})`
  );
}

// ── MercadoPago provider ─────────────────────────────────────────

export interface MercadoPagoConfig {
  accessToken: string;
  ownerIdType?: "CPF" | "CNPJ";
  ownerIdNumber?: string;
  testMode?: boolean;
}

export class MercadoPagoProvider implements PayoutProvider {
  readonly name = "mercadopago" as const;
  readonly apiHost = MERCADOPAGO_API_HOST;
  private readonly accessToken: string;
  private readonly ownerIdType: "CPF" | "CNPJ";
  private readonly ownerIdNumber: string;
  private readonly testMode: boolean;

  constructor(config: MercadoPagoConfig) {
    this.accessToken = config.accessToken;
    this.ownerIdType = config.ownerIdType ?? "CPF";
    this.ownerIdNumber = config.ownerIdNumber ?? "";
    this.testMode = config.testMode ?? true;
  }

  async sendPayout(req: PayoutRequest): Promise<PayoutResult> {
    const response = await sendPixPayout({
      accessToken: this.accessToken,
      amount: req.amount,
      pixKeyType: req.pixKeyType as "CPF" | "EMAIL" | "PHONE" | "EVP",
      pixKeyValue: req.pixKeyValue,
      ownerIdType: this.ownerIdType,
      ownerIdNumber: this.ownerIdNumber,
      externalReference: req.externalReference,
      testMode: this.testMode,
    });
    return {
      id: response.id,
      status: response.status,
      providerName: this.name,
      apiHost: this.apiHost,
      statusEndpoint: `/v1/transaction-intents/${response.id}`,
      raw: response.raw,
    };
  }

  async getStatus(transactionId: string): Promise<PayoutStatusResult> {
    const status = await getTransactionStatus(this.accessToken, transactionId, this.testMode);
    return {
      id: status.id,
      status: status.status,
      isTerminalSuccess: status.status === "approved" ||
        (this.testMode && status.status === "processed"),
      isTerminalFailure: ["failed", "refunded", "expired"].includes(status.status),
      raw: status.raw,
    };
  }

  async waitForSettlement(transactionId: string, opts?: WaitOpts): Promise<PayoutStatusResult> {
    const timeoutMs = opts?.timeoutMs ?? (this.testMode ? 60_000 : 15 * 60_000);
    const pollIntervalMs = opts?.pollIntervalMs ?? 3_000;

    const status = await waitForPayoutSettlement(this.accessToken, transactionId, {
      testMode: this.testMode,
      timeoutMs,
      pollIntervalMs,
    });

    return {
      id: status.id,
      status: status.status,
      isTerminalSuccess: status.status === "approved" ||
        (this.testMode && status.status === "processed"),
      isTerminalFailure: ["failed", "refunded", "expired"].includes(status.status),
      raw: status.raw,
    };
  }

  proverEnv(transactionId: string): Record<string, string> {
    return {
      MP_ACCESS_TOKEN: this.accessToken,
      MP_TRANSACTION_ID: transactionId,
      MP_TEST_MODE: this.testMode ? "true" : "false",
    };
  }
}

/** Build the GET URL path for a transaction intent (kept for external callers). */
export function transactionIntentPath(id: string): string {
  return `/v1/transaction-intents/${id}`;
}
