/**
 * Live PIX integration run.
 *
 * Local (hardhat):
 *   1. npx hardhat node
 *   2. npx hardhat run scripts/deploy.ts --network localhost
 *   3. npm run attestation
 *   npx hardhat run scripts/live-pix-run.ts --network localhost
 *   -> deploys MockERC20, mints to depositor (accounts[0])
 *
 * Sepolia:
 *   Set TOKEN_ADDRESS=<real USDC address> in .env.
 *   accounts[0] = DEPLOYER_PRIVATE_KEY (depositor, holds USDC)
 *   accounts[1] = RELAYER_PRIVATE_KEY  (relayer, needs ETH for gas)
 *   npx hardhat run scripts/live-pix-run.ts --network sepolia
 *   -> skips MockERC20 deploy/mint, uses TOKEN_ADDRESS directly
 *
 * Provider selection: PAYOUT_PROVIDER=asaas (default) | mercadopago
 * Amount: LIVE_FIAT_AMOUNT_CENTAVOS (default 50 => R$0.50).
 *         LIVE_TOKEN_AMOUNT (default 1, in whole token units).
 */
import { config as loadEnv } from "dotenv";
import { ethers } from "hardhat";
import { Contract } from "ethers";
import { RelayerAgent } from "../services/relayer/agent";
import { createPayoutProvider } from "../services/shared/payout";

const ERC20_ABI = [
  "function approve(address, uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

loadEnv();

const MIN_FULFILLMENT_WINDOW = 30 * 60;

const ESCROW_ABI = [
  "function createOrder(address token, uint256 amount, uint256 fiatAmount, bytes32 fiatRecipient, bytes32 paymentMethod, uint256 claimDeadline, uint256 fulfillmentWindow)",
  "function nextOrderId() view returns (uint256)",
  "function orders(uint256) view returns (address depositor, address token, uint256 amount, uint256 fiatAmount, bytes32 fiatRecipient, bytes32 paymentMethod, uint256 claimDeadline, uint256 fulfillmentDeadline, uint256 fulfillmentWindow, address relayer, uint256 attestationTimestamp, uint8 status, bytes32 transactionId)",
  "function treasury() view returns (address)",
];

async function main() {
  const escrowAddress = process.env.ESCROW_ADDRESS;
  if (!escrowAddress) {
    throw new Error("ESCROW_ADDRESS missing from .env (run deploy.ts first).");
  }

  const payoutProviderName = (process.env.PAYOUT_PROVIDER || "asaas").toLowerCase();
  const payoutProvider = createPayoutProvider();

  // Validate required env vars per provider.
  if (payoutProviderName === "asaas") {
    if (!process.env.ASAAS_API_KEY) {
      throw new Error("ASAAS_API_KEY is required when PAYOUT_PROVIDER=asaas");
    }
  } else if (payoutProviderName === "mercadopago") {
    const testMode = process.env.MERCADO_PAGO_TEST_MODE !== "false";
    const accessToken = testMode
      ? process.env.MERCADO_PAGO_ACCESS_TOKEN_TEST || process.env.MERCADO_PAGO_ACCESS_TOKEN
      : process.env.MERCADO_PAGO_ACCESS_TOKEN || process.env.MERCADO_PAGO_ACCESS_TOKEN_TEST;
    if (!accessToken) {
      throw new Error(
        "MercadoPago access token missing. Set MERCADO_PAGO_ACCESS_TOKEN or MERCADO_PAGO_ACCESS_TOKEN_TEST."
      );
    }
    if (!process.env.MP_OWNER_ID_NUMBER) {
      throw new Error("MP_OWNER_ID_NUMBER is required (recipient CPF/CNPJ) for MercadoPago");
    }
  }

  if (!process.env.PIX_KEY) throw new Error("PIX_KEY is required");

  const fiatAmountCentavos = BigInt(process.env.LIVE_FIAT_AMOUNT_CENTAVOS || "50");
  const attestationUrl = process.env.ATTESTATION_URL || "http://127.0.0.1:3001";
  const externalTokenAddress = process.env.TOKEN_ADDRESS;

  console.log("=== RelayPay LIVE PIX run ===");
  console.log(`Provider:       ${payoutProviderName} (host: ${payoutProvider.apiHost})`);
  console.log(`Amount:         R$${(Number(fiatAmountCentavos) / 100).toFixed(2)}`);
  console.log(`PIX key:        ${process.env.PIX_KEY} (${process.env.PIX_KEY_TYPE || "EVP"})`);
  console.log(`Escrow:         ${escrowAddress}`);
  console.log(`Attestation:    ${attestationUrl}`);
  console.log(`Token:          ${externalTokenAddress ?? "MockERC20 (deploy)"}`);
  console.log("");

  // accounts[0] = depositor (deployer on sepolia, holds USDC)
  // accounts[1] = relayer
  const [depositor, relayer] = await ethers.getSigners();

  const escrow = new Contract(escrowAddress, ESCROW_ABI, ethers.provider);

  let tokenAddress: string;
  let token: Contract;
  let tokenDecimals: number;

  if (externalTokenAddress) {
    // Real token (e.g. Circle USDC on Sepolia) — no deploy or mint needed.
    tokenAddress = externalTokenAddress;
    token = new Contract(tokenAddress, ERC20_ABI, ethers.provider);
    tokenDecimals = Number(await token.decimals());
    console.log(`[setup] Using existing token: ${tokenAddress} (${tokenDecimals} decimals)`);
  } else {
    // Local hardhat: deploy a fresh MockERC20.
    console.log("[setup] Deploying fresh MockERC20...");
    const MockERC20 = await ethers.getContractFactory("MockERC20", depositor);
    const deployed = await MockERC20.deploy("Mock USDC", "mUSDC");
    await deployed.waitForDeployment();
    tokenAddress = await deployed.getAddress();
    token = new Contract(tokenAddress, ERC20_ABI, ethers.provider);
    tokenDecimals = 18;
    // Mint a supply to the depositor.
    await (deployed as any).mint(depositor.address, ethers.parseUnits("100", tokenDecimals));
    console.log(`[setup] Token:          ${tokenAddress}`);
  }

  const tokenAmount = ethers.parseUnits(
    process.env.LIVE_TOKEN_AMOUNT ?? "1",
    tokenDecimals,
  );

  const fiatRecipient = ethers.keccak256(ethers.toUtf8Bytes(process.env.PIX_KEY!));
  const paymentMethod = ethers.keccak256(
    ethers.toUtf8Bytes(`${payoutProviderName}-pix`)
  );
  const latestBlock = await ethers.provider.getBlock("latest");
  const claimDeadline = latestBlock!.timestamp + 3600;

  const approveTx = await token.connect(depositor).approve(escrowAddress, tokenAmount) as any;
  await approveTx.wait();
  const orderIdBefore = Number(await escrow.nextOrderId());

  const createTx = await escrow
    .connect(depositor)
    .createOrder(
      tokenAddress,
      tokenAmount,
      fiatAmountCentavos,
      fiatRecipient,
      paymentMethod,
      claimDeadline,
      MIN_FULFILLMENT_WINDOW,
    );
  await createTx.wait();

  const orderId = orderIdBefore;
  console.log(
    `[depositor] Order ${orderId} created: ` +
      `${ethers.formatUnits(tokenAmount, tokenDecimals)} tokens -> R$${(
        Number(fiatAmountCentavos) / 100
      ).toFixed(2)}\n`
  );

  const rawTimeout = parseInt(
    process.env.PAYOUT_POLL_TIMEOUT_MS ||
    process.env.MERCADO_PAGO_POLL_TIMEOUT_MS ||
    "60000",
    10,
  );

  const agent = new RelayerAgent({
    signer: relayer,
    escrowAddress,
    attestationServiceUrl: attestationUrl,
    pollIntervalMs: 2000,
    mockMode: false,
    payoutProvider,
    pixKeyType: (process.env.PIX_KEY_TYPE as any) || "EVP",
    pixKeyValue: process.env.PIX_KEY!,
    payoutPollTimeoutMs: rawTimeout,
    payoutPollIntervalMs: parseInt(
      process.env.PAYOUT_POLL_INTERVAL_MS ||
      process.env.MERCADO_PAGO_POLL_INTERVAL_MS ||
      "3000",
      10,
    ),
  });

  console.log(
    "[relayer] Running single poll cycle (this may take a few minutes on live PIX)...\n"
  );
  await agent.poll();

  console.log("\n[assert] Final state...");
  const order = await escrow.orders(orderId);
  const status = Number(order.status);
  const statusName =
    ["Open", "Claimed", "Proven", "Settled", "Cancelled"][status] ||
    `Unknown(${status})`;
  console.log(`[assert] Order ${orderId} status: ${statusName}`);

  const fmt = (n: bigint) => ethers.formatUnits(n, tokenDecimals);
  const relayerBal = await token.balanceOf(relayer.address);
  const treasuryAddr = await escrow.treasury();
  const treasuryBal = await token.balanceOf(treasuryAddr);
  console.log(`[assert] Relayer balance:  ${fmt(relayerBal)} tokens`);
  console.log(`[assert] Treasury balance: ${fmt(treasuryBal)} tokens`);

  if (status !== 3) {
    throw new Error(`Expected Settled(3), got ${statusName}`);
  }

  console.log("\n=== LIVE PIX RUN PASSED ===");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("\n=== LIVE PIX RUN FAILED ===");
    console.error(err);
    process.exit(1);
  });
