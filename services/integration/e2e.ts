/**
 * End-to-end integration test.
 *
 * Run: npx hardhat run services/integration/e2e.ts
 *
 * Deploys all contracts on the in-process Hardhat node, starts the attestation
 * service, creates an order as a depositor, then runs the relayer agent which
 * automatically detects, claims, attests, proves, and settles the order.
 */
import { ethers } from "hardhat";
import { Server } from "http";
import { createServer } from "../attestation/server";
import { RelayerAgent } from "../relayer/agent";
import { Wallet } from "ethers";

const PROTOCOL_FEE_BPS = 30;
const SETTLEMENT_DELAY = 0;
const MIN_FULFILLMENT_WINDOW = 30 * 60;
const MAX_FULFILLMENT_WINDOW = 24 * 60 * 60;
const ATTESTATION_PORT = 3099;

async function main() {
  console.log("=== RelayPay E2E Integration Test ===\n");

  const [owner, depositor, relayerSigner, treasury] = await ethers.getSigners();
  const witnessWallet = Wallet.createRandom();

  // ── 1. Deploy contracts ─────────────────────────────────────────

  console.log("[deploy] Deploying contracts...");

  const NotaryRegistry = await ethers.getContractFactory("NotaryRegistry");
  const notaryRegistry = await NotaryRegistry.deploy(owner.address);
  await notaryRegistry.waitForDeployment();

  await notaryRegistry.addNotary(witnessWallet.address);
  console.log(`[deploy] Registered witness/notary: ${witnessWallet.address}`);

  const Verifier = await ethers.getContractFactory("EIP712PaymentVerifier");
  const verifier = await Verifier.deploy();
  await verifier.waitForDeployment();
  const verifierAddress = await verifier.getAddress();

  const chainId = (await ethers.provider.getNetwork()).chainId;

  const Escrow = await ethers.getContractFactory("RelayPayEscrow");
  const escrow = await Escrow.deploy(
    owner.address,
    verifierAddress,
    await notaryRegistry.getAddress(),
    treasury.address,
    PROTOCOL_FEE_BPS,
    SETTLEMENT_DELAY,
    MIN_FULFILLMENT_WINDOW,
    MAX_FULFILLMENT_WINDOW
  );
  await escrow.waitForDeployment();
  const escrowAddress = await escrow.getAddress();

  const MockERC20 = await ethers.getContractFactory("MockERC20");
  const token = await MockERC20.deploy("Mock USDC", "mUSDC");
  await token.waitForDeployment();
  const tokenAddress = await token.getAddress();

  const mintAmount = ethers.parseEther("10000");
  await token.mint(depositor.address, mintAmount);

  console.log(`[deploy] Escrow:   ${escrowAddress}`);
  console.log(`[deploy] Verifier: ${verifierAddress}`);
  console.log(`[deploy] Token:    ${tokenAddress}`);
  console.log(`[deploy] Chain ID: ${chainId}\n`);

  // ── 2. Start attestation service (in-process) ──────────────────

  const app = createServer({
    witnessWallet: witnessWallet as any,
    verifierAddress,
    chainId,
  });

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(ATTESTATION_PORT, () => {
      console.log(`[attestation] Running on port ${ATTESTATION_PORT}`);
      resolve(s);
    });
  });

  // ── 3. Create an order as depositor ────────────────────────────

  const orderAmount = ethers.parseEther("100");
  const fiatAmount = 100_00n;
  const fiatRecipient = ethers.keccak256(ethers.toUtf8Bytes("recipient@pix.com"));
  const paymentMethod = ethers.keccak256(ethers.toUtf8Bytes("mercadopago-pix"));
  const latestBlock = await ethers.provider.getBlock("latest");
  const claimDeadline = latestBlock!.timestamp + 3600;
  const fulfillmentWindow = MIN_FULFILLMENT_WINDOW;

  await token.connect(depositor).approve(escrowAddress, orderAmount);

  const createTx = await escrow.connect(depositor).createOrder(
    tokenAddress,
    orderAmount,
    fiatAmount,
    fiatRecipient,
    paymentMethod,
    claimDeadline,
    fulfillmentWindow
  );
  await createTx.wait();
  console.log("[depositor] Order 0 created (100 mUSDC, R$100.00)\n");

  // ── 4. Record balances before settlement ───────────────────────

  const relayerBalBefore = await token.balanceOf(relayerSigner.address);
  const treasuryBalBefore = await token.balanceOf(treasury.address);

  // ── 5. Run relayer agent (single poll cycle) ───────────────────
  // Pass Hardhat's in-process signer directly so the agent uses the
  // same provider as the rest of the test (no external RPC needed).

  const agent = new RelayerAgent({
    signer: relayerSigner,
    escrowAddress,
    attestationServiceUrl: `http://127.0.0.1:${ATTESTATION_PORT}`,
    pollIntervalMs: 1000,
  });

  console.log("[relayer] Running single poll cycle...\n");
  await agent.poll();

  // ── 6. Assertions ──────────────────────────────────────────────

  console.log("\n[assert] Checking final state...");

  const order = await escrow.orders(0);
  const status = Number(order.status);
  assert(status === 3, `Order status should be Settled(3), got ${status}`);

  const relayerBalAfter = await token.balanceOf(relayerSigner.address);
  const treasuryBalAfter = await token.balanceOf(treasury.address);

  const expectedFee = (orderAmount * BigInt(PROTOCOL_FEE_BPS)) / 10_000n;
  const expectedPayout = orderAmount - expectedFee;

  const relayerGain = relayerBalAfter - relayerBalBefore;
  const treasuryGain = treasuryBalAfter - treasuryBalBefore;

  assert(
    relayerGain === expectedPayout,
    `Relayer payout: expected ${expectedPayout}, got ${relayerGain}`
  );
  assert(
    treasuryGain === expectedFee,
    `Treasury fee: expected ${expectedFee}, got ${treasuryGain}`
  );

  const escrowBalance = await token.balanceOf(escrowAddress);
  assert(escrowBalance === 0n, `Escrow should be empty, got ${escrowBalance}`);

  console.log("[assert] Order status: Settled ✓");
  console.log(`[assert] Relayer received: ${ethers.formatEther(relayerGain)} mUSDC ✓`);
  console.log(`[assert] Treasury received: ${ethers.formatEther(treasuryGain)} mUSDC ✓`);
  console.log(`[assert] Escrow balance: 0 ✓`);

  // ── Cleanup ────────────────────────────────────────────────────

  server.close();
  console.log("\n=== E2E Test PASSED ===");
}

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("\n=== E2E Test FAILED ===");
    console.error(error);
    process.exit(1);
  });
