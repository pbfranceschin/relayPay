import { ethers, Contract, Wallet, JsonRpcProvider, Signer, NonceManager } from "ethers";
import { RelayerConfig, loadConfig, ESCROW_ABI } from "./config";
import { PayoutProvider, createPayoutProvider } from "../shared/payout";
import { createPresentation } from "../shared/prover";

// ── Order status enum (mirrors Solidity) ────────────────────────

const OrderStatus = { Open: 0, Claimed: 1, Proven: 2, Settled: 3, Cancelled: 4 } as const;

// ── Attestation service client ──────────────────────────────────

async function requestAttestationMock(
  serviceUrl: string,
  details: {
    serverIdentity: string;
    paymentMethod: string;
    fiatAmount: string;
    fiatRecipient: string;
    transactionId: string;
  }
): Promise<{ attestation: string; signature: string }> {
  const res = await fetch(`${serviceUrl}/attest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(details),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Attestation service returned ${res.status}: ${body}`);
  }

  return res.json() as Promise<{ attestation: string; signature: string }>;
}

async function requestAttestationWithPresentation(
  serviceUrl: string,
  presentationBytes: Buffer,
  paymentMethod: string,
  provider: string,
): Promise<{ attestation: string; signature: string }> {
  const res = await fetch(`${serviceUrl}/attest-presentation`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      presentation: presentationBytes.toString("base64"),
      paymentMethod,
      provider,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Attestation service returned ${res.status}: ${body}`);
  }

  return res.json() as Promise<{ attestation: string; signature: string }>;
}

// ── Fiat payment (mock vs real) ─────────────────────────────────

interface FiatPaymentResult {
  serverIdentity: string;
  transactionId: string;
  providerTransactionId?: string;
  providerName?: string;
}

function mockFiatPayment(
  order: { fiatAmount: bigint; fiatRecipient: string; paymentMethod: string },
  apiHost: string,
): FiatPaymentResult {
  const serverIdentity = ethers.keccak256(ethers.toUtf8Bytes(apiHost));
  const transactionId = ethers.keccak256(
    ethers.toUtf8Bytes(`mock-tx-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  );
  console.log(`  [mock-pay] Simulated fiat payment of ${order.fiatAmount} centavos`);
  return { serverIdentity, transactionId };
}

async function realFiatPayment(
  order: { fiatAmount: bigint; fiatRecipient: string; paymentMethod: string },
  orderId: number,
  provider: PayoutProvider,
  opts: {
    pixKeyType: "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP";
    pixKeyValue: string;
    pollTimeoutMs: number;
    pollIntervalMs: number;
  },
): Promise<FiatPaymentResult> {
  const amountReais = Number(order.fiatAmount) / 100;

  console.log(`  [pix-pay] Sending R$${amountReais.toFixed(2)} via PIX (${provider.name})...`);

  const payout = await provider.sendPayout({
    amount: amountReais,
    pixKeyType: opts.pixKeyType,
    pixKeyValue: opts.pixKeyValue,
    externalReference: `relaypay-order-${orderId}-${Date.now()}`,
  });

  console.log(`  [pix-pay] Payout created: id=${payout.id} status=${payout.status}`);

  const final = await provider.waitForSettlement(payout.id, {
    timeoutMs: opts.pollTimeoutMs,
    pollIntervalMs: opts.pollIntervalMs,
  });

  console.log(`  [pix-pay] Payout settled: status=${final.status}`);

  if (final.isTerminalFailure) {
    throw new Error(`PIX payout failed with status: ${final.status}`);
  }
  if (!final.isTerminalSuccess) {
    throw new Error(`PIX payout unexpected status: ${final.status}`);
  }

  const serverIdentity = ethers.keccak256(ethers.toUtf8Bytes(provider.apiHost));
  const transactionId = ethers.keccak256(ethers.toUtf8Bytes(payout.id));

  return {
    serverIdentity,
    transactionId,
    providerTransactionId: payout.id,
    providerName: provider.name,
  };
}

// ── Relayer Agent ───────────────────────────────────────────────

export interface RelayerAgentOpts {
  signer: Signer;
  escrowAddress: string;
  attestationServiceUrl: string;
  pollIntervalMs?: number;
  mockMode?: boolean;
  payoutProvider?: PayoutProvider;
  pixKeyType?: "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP";
  pixKeyValue?: string;
  payoutPollTimeoutMs?: number;
  payoutPollIntervalMs?: number;
}

export class RelayerAgent {
  private escrow: Contract;
  private attestationUrl: string;
  private pollIntervalMs: number;
  private mockMode: boolean;
  private payoutProvider: PayoutProvider | undefined;
  private payoutApiHost: string;
  private pixKeyType: "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP";
  private pixKeyValue: string;
  private payoutPollTimeoutMs: number;
  private payoutPollIntervalMs: number;
  private signerAddress!: string;
  private running = false;
  private processedOrders = new Set<number>();

  constructor(opts: RelayerAgentOpts) {
    const signerWithNonce = new NonceManager(opts.signer);
    this.escrow = new Contract(opts.escrowAddress, ESCROW_ABI, signerWithNonce);
    this.attestationUrl = opts.attestationServiceUrl;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000;
    this.mockMode = opts.mockMode ?? true;
    this.payoutProvider = opts.payoutProvider;
    this.payoutApiHost = opts.payoutProvider?.apiHost ?? "api.asaas.com";
    this.pixKeyType = opts.pixKeyType ?? "EVP";
    this.pixKeyValue = opts.pixKeyValue ?? "";
    this.payoutPollTimeoutMs = opts.payoutPollTimeoutMs ?? 60_000;
    this.payoutPollIntervalMs = opts.payoutPollIntervalMs ?? 3_000;
  }

  private async ensureAddress(): Promise<string> {
    if (!this.signerAddress) {
      this.signerAddress = await (this.escrow.runner as Signer).getAddress();
    }
    return this.signerAddress;
  }

  get address(): Promise<string> {
    return this.ensureAddress();
  }

  static fromConfig(config: RelayerConfig): RelayerAgent {
    const provider = new JsonRpcProvider(config.rpcUrl);
    const wallet = new Wallet(config.relayerPrivateKey, provider);
    const payoutProvider = createPayoutProvider();
    return new RelayerAgent({
      signer: wallet,
      escrowAddress: config.escrowAddress,
      attestationServiceUrl: config.attestationServiceUrl,
      pollIntervalMs: config.pollIntervalMs,
      mockMode: config.mockMode,
      payoutProvider,
      pixKeyType: config.pixKeyType,
      pixKeyValue: config.pixKeyValue,
      payoutPollTimeoutMs: config.payoutPollTimeoutMs,
      payoutPollIntervalMs: config.payoutPollIntervalMs,
    });
  }

  async processOrder(orderId: number): Promise<void> {
    if (this.processedOrders.has(orderId)) return;

    const order = await this.escrow.orders(orderId);
    const status = Number(order.status);

    if (status === OrderStatus.Proven) {
      try {
        console.log(`\n[order ${orderId}] Retrying settlement...`);
        const settleTx = await this.escrow.finalizeSettlement(orderId);
        await settleTx.wait();
        console.log(`  [settle] Order ${orderId} settled!`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`  [settle] Retry failed for order ${orderId}: ${msg}`);
      }
      this.processedOrders.add(orderId);
      return;
    }

    if (status !== OrderStatus.Open) {
      console.log(`  [order ${orderId}] Skipping (status=${status})`);
      this.processedOrders.add(orderId);
      return;
    }

    console.log(`\n[order ${orderId}] Processing...`);

    // Step 1: Claim
    try {
      console.log(`  [claim] Claiming order ${orderId}...`);
      const claimTx = await this.escrow.claimOrder(orderId);
      await claimTx.wait();
      console.log(`  [claim] Order ${orderId} claimed`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  [claim] Failed to claim order ${orderId}: ${msg}`);
      this.processedOrders.add(orderId);
      return;
    }

    // Step 2: Fiat payment (mock or real)
    let paymentResult: FiatPaymentResult;
    try {
      if (this.mockMode) {
        paymentResult = mockFiatPayment(
          {
            fiatAmount: order.fiatAmount,
            fiatRecipient: order.fiatRecipient,
            paymentMethod: order.paymentMethod,
          },
          this.payoutApiHost,
        );
      } else {
        if (!this.payoutProvider) {
          throw new Error("payoutProvider is required in non-mock mode");
        }
        paymentResult = await realFiatPayment(
          {
            fiatAmount: order.fiatAmount,
            fiatRecipient: order.fiatRecipient,
            paymentMethod: order.paymentMethod,
          },
          orderId,
          this.payoutProvider,
          {
            pixKeyType: this.pixKeyType,
            pixKeyValue: this.pixKeyValue,
            pollTimeoutMs: this.payoutPollTimeoutMs,
            pollIntervalMs: this.payoutPollIntervalMs,
          },
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  [pay] Fiat payment failed for order ${orderId}: ${msg}`);
      this.processedOrders.add(orderId);
      return;
    }

    // Step 3: Get attestation (mock or TLSNotary)
    let attestation: string;
    let signature: string;
    try {
      if (this.mockMode) {
        console.log(`  [attest] Requesting mock attestation...`);
        const result = await requestAttestationMock(this.attestationUrl, {
          serverIdentity: paymentResult.serverIdentity,
          paymentMethod: order.paymentMethod,
          fiatAmount: order.fiatAmount.toString(),
          fiatRecipient: order.fiatRecipient,
          transactionId: paymentResult.transactionId,
        });
        attestation = result.attestation;
        signature = result.signature;
      } else {
        console.log(`  [tlsn] Creating TLSNotary presentation...`);
        const provider = this.payoutProvider!;
        const presentationBytes = await createPresentation({
          provider: provider.name as "mercadopago" | "asaas",
          transactionId: paymentResult.providerTransactionId!,
          proverEnv: provider.proverEnv(paymentResult.providerTransactionId!),
        });
        console.log(`  [tlsn] Presentation ready (${presentationBytes.length} bytes)`);

        console.log(`  [attest] Requesting attestation with TLSNotary proof...`);
        const result = await requestAttestationWithPresentation(
          this.attestationUrl,
          presentationBytes,
          order.paymentMethod,
          provider.name,
        );
        attestation = result.attestation;
        signature = result.signature;
      }
      console.log(`  [attest] Received attestation`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  [attest] Failed for order ${orderId}: ${msg}`);
      this.processedOrders.add(orderId);
      return;
    }

    // Step 4: Submit proof on-chain
    try {
      console.log(`  [prove] Submitting proof...`);
      const proveTx = await this.escrow.submitProof(orderId, attestation, signature);
      await proveTx.wait();
      console.log(`  [prove] Proof submitted`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  [prove] Failed for order ${orderId}: ${msg}`);
      this.processedOrders.add(orderId);
      return;
    }

    // Step 5: Finalize settlement
    try {
      console.log(`  [settle] Finalizing settlement...`);
      const settleTx = await this.escrow.finalizeSettlement(orderId);
      await settleTx.wait();
      console.log(`  [settle] Order ${orderId} settled!`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  [settle] Failed for order ${orderId}: ${msg}`);
    }

    this.processedOrders.add(orderId);
  }

  async poll(): Promise<void> {
    const totalOrders = Number(await this.escrow.nextOrderId());
    for (let i = 0; i < totalOrders; i++) {
      await this.processOrder(i);
    }
  }

  async run(): Promise<void> {
    this.running = true;
    const addr = await this.ensureAddress();
    console.log(`[relayer] Agent started (address: ${addr})`);
    console.log(`[relayer] Escrow: ${this.escrow.target}`);
    console.log(`[relayer] Attestation service: ${this.attestationUrl}`);
    const providerLabel = this.payoutProvider
      ? `LIVE (${this.payoutProvider.name} PIX)`
      : "MOCK";
    console.log(`[relayer] Mode: ${this.mockMode ? "MOCK" : providerLabel}`);

    while (this.running) {
      try {
        await this.poll();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[relayer] Poll error: ${msg}`);
      }
      await sleep(this.pollIntervalMs);
    }
  }

  stop(): void {
    this.running = false;
    console.log("[relayer] Agent stopping...");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Standalone entry point ──────────────────────────────────────

if (require.main === module) {
  const config = loadConfig();
  if (!config.relayerPrivateKey || !config.escrowAddress) {
    console.error("Required env vars: RELAYER_PRIVATE_KEY, ESCROW_ADDRESS");
    process.exit(1);
  }
  if (!config.mockMode) {
    if (config.payoutProvider === "asaas" && !config.asaasApiKey) {
      console.error("MOCK_MODE=false with PAYOUT_PROVIDER=asaas requires ASAAS_API_KEY");
      process.exit(1);
    }
    if (config.payoutProvider === "mercadopago" && !config.mercadoPagoAccessToken) {
      console.error(
        "MOCK_MODE=false with PAYOUT_PROVIDER=mercadopago requires MERCADO_PAGO_ACCESS_TOKEN"
      );
      process.exit(1);
    }
    if (!config.pixKeyValue) {
      console.error("MOCK_MODE=false requires PIX_KEY");
      process.exit(1);
    }
  }
  const agent = RelayerAgent.fromConfig(config);
  agent.run();

  process.on("SIGINT", () => {
    agent.stop();
    process.exit(0);
  });
}
