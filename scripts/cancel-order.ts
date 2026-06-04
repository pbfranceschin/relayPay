/**
 * Cancel expired orders and recover escrowed USDC to the depositor.
 *
 * Usage:
 *   npx hardhat run scripts/cancel-order.ts --network sepolia
 *   npx hardhat run scripts/cancel-order.ts --network sepolia -- 1 3
 *
 * If no order IDs are supplied as trailing args, defaults to ORDER_IDS env var
 * (comma-separated), or falls back to prompting you with order state only.
 *
 * Cancellation rules (from RelayPayEscrow):
 *   - Open:    block.timestamp >= claimDeadline
 *   - Claimed: block.timestamp > fulfillmentDeadline
 *   - Any other status: not cancellable
 */
import { config as loadEnv } from "dotenv";
import { ethers } from "hardhat";
import { Contract } from "ethers";

loadEnv();

const ESCROW_ABI = [
  "function cancelOrder(uint256 orderId)",
  "function nextOrderId() view returns (uint256)",
  "function orders(uint256) view returns (address depositor, address token, uint256 amount, uint256 fiatAmount, bytes32 fiatRecipient, bytes32 paymentMethod, uint256 claimDeadline, uint256 fulfillmentDeadline, uint256 fulfillmentWindow, address relayer, uint256 attestationTimestamp, uint8 status, bytes32 transactionId)",
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];

const STATUS = ["Open", "Claimed", "Proven", "Settled", "Cancelled"];

function fmt(ts: bigint): string {
  if (ts === 0n) return "—";
  return new Date(Number(ts) * 1000).toISOString();
}

async function main() {
  const escrowAddress = process.env.ESCROW_ADDRESS;
  if (!escrowAddress) throw new Error("ESCROW_ADDRESS missing from .env");

  const [depositor] = await ethers.getSigners();
  const escrow = new Contract(escrowAddress, ESCROW_ABI, depositor);

  // Resolve which order IDs to inspect via ORDER_IDS env var (comma-separated).
  const envIds = (process.env.ORDER_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const rawIds = envIds;

  let orderIds: number[];
  if (rawIds.length > 0) {
    orderIds = rawIds.map(Number);
  } else {
    // Default: show all orders up to nextOrderId - 1.
    const next = Number(await escrow.nextOrderId());
    orderIds = Array.from({ length: next }, (_, i) => i);
    console.log(`No order IDs specified — inspecting all ${next} order(s).\n`);
  }

  const now = BigInt(Math.floor(Date.now() / 1000));
  const block = await ethers.provider.getBlock("latest");
  const blockTs = BigInt(block!.timestamp);

  console.log(`Escrow:    ${escrowAddress}`);
  console.log(`Depositor: ${depositor.address}`);
  console.log(`Block ts:  ${fmt(blockTs)}  (approx. now: ${fmt(now)})\n`);

  for (const id of orderIds) {
    const o = await escrow.orders(id);
    const status: number = Number(o.status);
    const statusName = STATUS[status] ?? `Unknown(${status})`;

    console.log(`─── Order ${id} ─────────────────────────────────`);
    console.log(`  Status:              ${statusName}`);
    console.log(`  Depositor:           ${o.depositor}`);
    console.log(`  Token:               ${o.token}`);

    let symbol = "tokens";
    let decimals = 18;
    try {
      const token = new Contract(o.token, ERC20_ABI, ethers.provider);
      symbol = await token.symbol();
      decimals = Number(await token.decimals());
    } catch {}
    console.log(`  Amount:              ${ethers.formatUnits(o.amount, decimals)} ${symbol}`);
    console.log(`  Claim deadline:      ${fmt(o.claimDeadline)}`);
    console.log(`  Fulfillment deadline:${fmt(o.fulfillmentDeadline)}`);

    let cancellable = false;
    let reason = "";

    if (status === 0 /* Open */) {
      if (blockTs >= o.claimDeadline) {
        cancellable = true;
      } else {
        const secsLeft = Number(o.claimDeadline - blockTs);
        reason = `claim deadline not reached (${secsLeft}s remaining)`;
      }
    } else if (status === 1 /* Claimed */) {
      if (blockTs > o.fulfillmentDeadline) {
        cancellable = true;
      } else {
        const secsLeft = Number(o.fulfillmentDeadline - blockTs);
        reason = `fulfillment window not expired (${secsLeft}s remaining)`;
      }
    } else {
      reason = `status is ${statusName}`;
    }

    if (!cancellable) {
      console.log(`  → NOT cancellable: ${reason}\n`);
      continue;
    }

    if (o.depositor.toLowerCase() !== depositor.address.toLowerCase()) {
      console.log(`  → Cancellable but depositor mismatch`);
      console.log(`    Order depositor: ${o.depositor}`);
      console.log(`    Our address:     ${depositor.address}`);
      console.log(`    Skipping — only the depositor can cancel.\n`);
      continue;
    }

    console.log(`  → Cancellable — sending cancelOrder(${id})...`);

    const token = new Contract(o.token, ERC20_ABI, ethers.provider);
    const balBefore = await token.balanceOf(depositor.address);

    const tx = await escrow.cancelOrder(id);
    const receipt = await tx.wait();
    console.log(`  ✓ Cancelled in tx ${receipt.hash}`);

    const balAfter = await token.balanceOf(depositor.address);
    const recovered = balAfter - balBefore;
    console.log(
      `  Recovered: ${ethers.formatUnits(recovered, decimals)} ${symbol}  ` +
      `(balance: ${ethers.formatUnits(balBefore, decimals)} → ${ethers.formatUnits(balAfter, decimals)})\n`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
