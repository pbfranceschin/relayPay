import { ethers, Contract, Wallet, JsonRpcProvider, Signer } from "ethers";
import { RelayerConfig, loadConfig, ESCROW_ABI } from "./config";

// ── Order status enum (mirrors Solidity) ────────────────────────

const OrderStatus = { Open: 0, Claimed: 1, Proven: 2, Settled: 3, Cancelled: 4 } as const;

// ── Attestation service client ──────────────────────────────────

async function requestAttestation(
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

// ── Mock fiat payment ───────────────────────────────────────────

function mockFiatPayment(order: {
  fiatAmount: bigint;
  fiatRecipient: string;
  paymentMethod: string;
}): { serverIdentity: string; transactionId: string } {
  const serverIdentity = ethers.keccak256(ethers.toUtf8Bytes("api.mercadopago.com"));
  const transactionId = ethers.keccak256(
    ethers.toUtf8Bytes(`mock-tx-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  );
  console.log(`  [mock-pay] Simulated fiat payment of ${order.fiatAmount} centavos`);
  return { serverIdentity, transactionId };
}

// ── Relayer Agent ───────────────────────────────────────────────

export interface RelayerAgentOpts {
  signer: Signer;
  escrowAddress: string;
  attestationServiceUrl: string;
  pollIntervalMs?: number;
}

export class RelayerAgent {
  private escrow: Contract;
  private attestationUrl: string;
  private pollIntervalMs: number;
  private signerAddress!: string;
  private running = false;
  private processedOrders = new Set<number>();

  /**
   * Create from explicit signer (for in-process Hardhat testing)
   * or from a RelayerConfig (for standalone mode).
   */
  constructor(opts: RelayerAgentOpts) {
    this.escrow = new Contract(opts.escrowAddress, ESCROW_ABI, opts.signer);
    this.attestationUrl = opts.attestationServiceUrl;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000;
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
    });
  }

  async processOrder(orderId: number): Promise<void> {
    if (this.processedOrders.has(orderId)) return;

    const order = await this.escrow.orders(orderId);
    const status = Number(order.status);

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

    // Step 2: Mock fiat payment
    const { serverIdentity, transactionId } = mockFiatPayment({
      fiatAmount: order.fiatAmount,
      fiatRecipient: order.fiatRecipient,
      paymentMethod: order.paymentMethod,
    });

    // Step 3: Get attestation
    let attestation: string;
    let signature: string;
    try {
      console.log(`  [attest] Requesting attestation...`);
      const result = await requestAttestation(this.attestationUrl, {
        serverIdentity,
        paymentMethod: order.paymentMethod,
        fiatAmount: order.fiatAmount.toString(),
        fiatRecipient: order.fiatRecipient,
        transactionId,
      });
      attestation = result.attestation;
      signature = result.signature;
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

  /**
   * Run a single poll cycle: scan all orders and process any open ones.
   */
  async poll(): Promise<void> {
    const totalOrders = Number(await this.escrow.nextOrderId());
    for (let i = 0; i < totalOrders; i++) {
      await this.processOrder(i);
    }
  }

  /**
   * Run the agent in a loop, polling for new orders.
   */
  async run(): Promise<void> {
    this.running = true;
    const addr = await this.ensureAddress();
    console.log(`[relayer] Agent started (address: ${addr})`);
    console.log(`[relayer] Escrow: ${this.escrow.target}`);
    console.log(`[relayer] Attestation service: ${this.attestationUrl}`);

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
  const agent = RelayerAgent.fromConfig(config);
  agent.run();

  process.on("SIGINT", () => {
    agent.stop();
    process.exit(0);
  });
}
