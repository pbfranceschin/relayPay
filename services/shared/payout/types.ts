export interface PayoutRequest {
  amount: number;
  pixKeyType: "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP";
  pixKeyValue: string;
  externalReference: string;
  description?: string;
}

export interface PayoutResult {
  id: string;
  status: string;
  providerName: string;
  apiHost: string;
  statusEndpoint: string;
  raw: Record<string, unknown>;
}

export interface PayoutStatusResult {
  id: string;
  status: string;
  isTerminalSuccess: boolean;
  isTerminalFailure: boolean;
  raw: Record<string, unknown>;
}

export interface WaitOpts {
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface PayoutProvider {
  readonly name: string;
  readonly apiHost: string;

  sendPayout(req: PayoutRequest): Promise<PayoutResult>;
  getStatus(transactionId: string): Promise<PayoutStatusResult>;
  waitForSettlement(transactionId: string, opts?: WaitOpts): Promise<PayoutStatusResult>;
  /** Returns the env vars to inject into the Rust TLSNotary prover binary. */
  proverEnv(transactionId: string): Record<string, string>;
}
