import { PayoutProvider, PayoutRequest, PayoutResult, PayoutStatusResult, WaitOpts } from "./types";

const ASAAS_PROD_HOST = "api.asaas.com";
const ASAAS_SANDBOX_HOST = "api-sandbox.asaas.com";

export interface AsaasConfig {
  apiKey: string;
  sandbox?: boolean;
}

export class AsaasProvider implements PayoutProvider {
  readonly name = "asaas" as const;
  readonly apiHost: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly sandbox: boolean;

  constructor(config: AsaasConfig) {
    this.sandbox = config.sandbox ?? true;
    this.apiHost = this.sandbox ? ASAAS_SANDBOX_HOST : ASAAS_PROD_HOST;
    this.baseUrl = `https://${this.apiHost}`;
    this.apiKey = config.apiKey;
  }

  private get headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      "access_token": this.apiKey,
    };
  }

  async sendPayout(req: PayoutRequest): Promise<PayoutResult> {
    const body: Record<string, unknown> = {
      value: req.amount,
      pixAddressKey: req.pixKeyValue,
      pixAddressKeyType: req.pixKeyType,
      externalReference: req.externalReference,
    };
    if (req.description) body.description = req.description;

    const res = await fetch(`${this.baseUrl}/v3/transfers`, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify(body),
    });

    const raw = await res.json() as Record<string, unknown>;

    if (!res.ok) {
      throw new Error(
        `Asaas POST /v3/transfers failed (${res.status}): ` + JSON.stringify(raw)
      );
    }

    const id = String(raw.id ?? "");
    return {
      id,
      status: String(raw.status ?? ""),
      providerName: this.name,
      apiHost: this.apiHost,
      statusEndpoint: `/v3/transfers/${id}`,
      raw,
    };
  }

  async getStatus(transactionId: string): Promise<PayoutStatusResult> {
    const res = await fetch(`${this.baseUrl}/v3/transfers/${transactionId}`, {
      method: "GET",
      headers: this.headers,
    });

    const raw = await res.json() as Record<string, unknown>;

    if (!res.ok) {
      throw new Error(
        `Asaas GET /v3/transfers/${transactionId} failed (${res.status}): ` + JSON.stringify(raw)
      );
    }

    const status = String(raw.status ?? "");
    return {
      id: String(raw.id ?? ""),
      status,
      isTerminalSuccess: status === "DONE",
      isTerminalFailure: status === "FAILED" || status === "CANCELLED",
      raw,
    };
  }

  async waitForSettlement(transactionId: string, opts?: WaitOpts): Promise<PayoutStatusResult> {
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const pollIntervalMs = opts?.pollIntervalMs ?? 3_000;
    const deadline = Date.now() + timeoutMs;
    let last: PayoutStatusResult | undefined;

    while (Date.now() < deadline) {
      const status = await this.getStatus(transactionId);
      last = status;

      if (status.isTerminalSuccess || status.isTerminalFailure) {
        return status;
      }

      await new Promise<void>((r) => setTimeout(r, pollIntervalMs));
    }

    try {
      last = await this.getStatus(transactionId);
      if (last.isTerminalSuccess || last.isTerminalFailure) return last;
    } catch {}

    const lastStatusLabel = last?.status ?? "unknown";
    throw new Error(
      `Asaas transfer ${transactionId} did not reach a terminal status within ${timeoutMs}ms ` +
        `(last status: ${lastStatusLabel})`
    );
  }

  proverEnv(transactionId: string): Record<string, string> {
    return {
      ASAAS_API_KEY: this.apiKey,
      ASAAS_TRANSFER_ID: transactionId,
      ASAAS_SANDBOX: this.sandbox ? "true" : "false",
    };
  }
}
