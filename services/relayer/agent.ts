import { ethers, Contract, Wallet, JsonRpcProvider, Signer, NonceManager } from "ethers";
import { RelayerConfig, loadConfig, ESCROW_ABI } from "./config";
import {
  sendPixPayout,
  waitForPayoutSettlement,
  MERCADOPAGO_API_HOST,
} from "../shared/mercadopago";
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
): Promise<{ attestation: string; signature: string }> {
  const res = await fetch(`${serviceUrl}/attest-presentation`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      presentation: presentationBytes.toString("base64"),
      paymentMethod,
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
  mpTransactionId?: string;
}

function mockFiatPayment(order: {
  fiatAmount: bigint;
  fiatRecipient: string;
  paymentMethod: string;
}): FiatPaymentResult {
  const serverIdentity = ethers.keccak256(ethers.toUtf8Bytes(MERCADOPAGO_API_HOST));
  const transactionId = ethers.keccak256(
    ethers.toUtf8Bytes(`mock-tx-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  );
  console.log(`  [mock-pay] Simulated fiat payment of ${order.fiatAmount} centavos`);
  return { serverIdentity, transactionId };
}

async function realFiatPayment(
  order: { fiatAmount: bigint; fiatRecipient: string; paymentMethod: string },
  orderId: number,
  mpConfig: {
    accessToken: string;
    pixKeyType: "CPF" | "EMAIL" | "PHONE" | "EVP";
    pixKeyValue: string;
    testMode: boolean;
    pollTimeoutMs: number;
    pollIntervalMs: number;
    acceptProcessedOnTimeout: boolean;
  },
): Promise<FiatPaymentResult> {
  const amountReais = Number(order.fiatAmount) / 100;

  console.log(`  [pix-pay] Sending R$${amountReais.toFixed(2)} via PIX...`);

  const payout = await sendPixPayout({
    accessToken: mpConfig.accessToken,
    amount: amountReais,
    pixKeyType: mpConfig.pixKeyType,
    pixKeyValue: mpConfig.pixKeyValue,
    externalReference: `relaypay-order-${orderId}-${Date.now()}`,
    testMode: mpConfig.testMode,
  });

  console.log(`  [pix-pay] Payout created: id=${payout.id} status=${payout.status}`);

  const final = await waitForPayoutSettlement(
    mpConfig.accessToken,
    payout.id,
    {
      testMode: mpConfig.testMode,
      timeoutMs: mpConfig.pollTimeoutMs,
      pollIntervalMs: mpConfig.pollIntervalMs,
      acceptProcessedOnTimeout: mpConfig.acceptProcessedOnTimeout,
    },
  );

  console.log(`  [pix-pay] Payout settled: status=${final.status}`);

  if (["failed", "refunded", "expired"].includes(final.status)) {
    throw new Error(`PIX payout failed with status: ${final.status}`);
  }
  if (final.status !== "approved" && final.status !== "processed") {
    throw new Error(`PIX payout unexpected status: ${final.status}`);
  }

  const serverIdentity = ethers.keccak256(ethers.toUtf8Bytes(MERCADOPAGO_API_HOST));
  const transactionId = ethers.keccak256(ethers.toUtf8Bytes(payout.id));

  return { serverIdentity, transactionId, mpTransactionId: payout.id };
}

// ── Relayer Agent ───────────────────────────────────────────────

export interface RelayerAgentOpts {
  signer: Signer;
  escrowAddress: string;
  attestationServiceUrl: string;
  pollIntervalMs?: number;
  mockMode?: boolean;
  mercadoPagoAccessToken?: string;
  pixKeyType?: "CPF" | "EMAIL" | "PHONE" | "EVP";
  pixKeyValue?: string;
  mercadoPagoTestMode?: boolean;
  mercadoPagoPollTimeoutMs?: number;
  mercadoPagoPollIntervalMs?: number;
  mercadoPagoAcceptProcessedOnTimeout?: boolean;
}

export class RelayerAgent {
  private escrow: Contract;
  private attestationUrl: string;
  private pollIntervalMs: number;
  private mockMode: boolean;
  private mpConfig: {
    accessToken: string;
    pixKeyType: "CPF" | "EMAIL" | "PHONE" | "EVP";
    pixKeyValue: string;
    testMode: boolean;
    pollTimeoutMs: number;
    pollIntervalMs: number;
    acceptProcessedOnTimeout: boolean;
  };
  private signerAddress!: string;
  private running = false;
  private processedOrders = new Set<number>();

  constructor(opts: RelayerAgentOpts) {
    // NonceManager avoids nonce reuse across many sequential txs.
    const signerWithNonce = new NonceManager(opts.signer);
    this.escrow = new Contract(opts.escrowAddress, ESCROW_ABI, signerWithNonce);
    this.attestationUrl = opts.attestationServiceUrl;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000;
    this.mockMode = opts.mockMode ?? true;
    this.mpConfig = {
      accessToken: opts.mercadoPagoAccessToken ?? "",
      pixKeyType: opts.pixKeyType ?? "EVP",
      pixKeyValue: opts.pixKeyValue ?? "",
      testMode: opts.mercadoPagoTestMode ?? true,
      pollTimeoutMs: opts.mercadoPagoPollTimeoutMs ?? 60_000,
      pollIntervalMs: opts.mercadoPagoPollIntervalMs ?? 3_000,
      acceptProcessedOnTimeout: opts.mercadoPagoAcceptProcessedOnTimeout ?? false,
    };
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
    return new RelayerAgent({
      signer: wallet,
      escrowAddress: config.escrowAddress,
      attestationServiceUrl: config.attestationServiceUrl,
      pollIntervalMs: config.pollIntervalMs,
      mockMode: config.mockMode,
      mercadoPagoAccessToken: config.mercadoPagoAccessToken,
      pixKeyType: config.pixKeyType,
      pixKeyValue: config.pixKeyValue,
      mercadoPagoTestMode: config.mercadoPagoTestMode,
      mercadoPagoPollTimeoutMs: config.mercadoPagoPollTimeoutMs,
      mercadoPagoPollIntervalMs: config.mercadoPagoPollIntervalMs,
      mercadoPagoAcceptProcessedOnTimeout: config.mercadoPagoAcceptProcessedOnTimeout,
    });
  }

  async processOrder(orderId: number): Promise<void> {
    if (this.processedOrders.has(orderId)) return;

    const order = await this.escrow.orders(orderId);
    const status = Number(order.status);

    // If proof was already submitted but settlement failed earlier, retry settle.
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
        paymentResult = mockFiatPayment({
          fiatAmount: order.fiatAmount,
          fiatRecipient: order.fiatRecipient,
          paymentMethod: order.paymentMethod,
        });
      } else {
        paymentResult = await realFiatPayment(
          {
            fiatAmount: order.fiatAmount,
            fiatRecipient: order.fiatRecipient,
            paymentMethod: order.paymentMethod,
          },
          orderId,
          this.mpConfig,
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
        // Run TLSNotary prover to create a verifiable Presentation.
        console.log(`  [tlsn] Creating TLSNotary presentation...`);
        const presentationBytes = await createPresentation({
          accessToken: this.mpConfig.accessToken,
          transactionId: paymentResult.mpTransactionId!,
          testMode: this.mpConfig.testMode,
        });
        console.log(`  [tlsn] Presentation ready (${presentationBytes.length} bytes)`);

        // Send to attestation service for verification + EIP-712 signing.
        console.log(`  [attest] Requesting attestation with TLSNotary proof...`);
        const result = await requestAttestationWithPresentation(
          this.attestationUrl,
          presentationBytes,
          order.paymentMethod,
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
    console.log(`[relayer] Mode: ${this.mockMode ? "MOCK" : "LIVE (MercadoPago PIX)"}`);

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
  if (!config.mockMode && !config.mercadoPagoAccessToken) {
    console.error("MOCK_MODE=false requires MERCADO_PAGO_ACCESS_TOKEN_TEST or MERCADO_PAGO_ACCESS_TOKEN");
    process.exit(1);
  }
  const agent = RelayerAgent.fromConfig(config);
  agent.run();

  process.on("SIGINT", () => {
    agent.stop();
    process.exit(0);
  });
}
