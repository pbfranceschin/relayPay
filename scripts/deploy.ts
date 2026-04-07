import { ethers } from "hardhat";

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Deploying contracts with:", deployer.address);

  // 1. NotaryRegistry
  const NotaryRegistry = await ethers.getContractFactory("NotaryRegistry");
  const notaryRegistry = await NotaryRegistry.deploy(deployer.address);
  await notaryRegistry.waitForDeployment();
  const registryAddr = await notaryRegistry.getAddress();
  console.log("NotaryRegistry deployed to:", registryAddr);

  // 2. EIP712PaymentVerifier
  const Verifier = await ethers.getContractFactory("EIP712PaymentVerifier");
  const verifier = await Verifier.deploy();
  await verifier.waitForDeployment();
  const verifierAddr = await verifier.getAddress();
  console.log("EIP712PaymentVerifier deployed to:", verifierAddr);

  // 3. RelayPayEscrow
  const PROTOCOL_FEE_BPS = 30;          // 0.3%
  const SETTLEMENT_DELAY = 0;           // Phase 1: immediate
  const MIN_FULFILLMENT_WINDOW = 30 * 60;  // 30 minutes
  const MAX_FULFILLMENT_WINDOW = 24 * 60 * 60; // 24 hours
  const treasury = deployer.address;     // deployer acts as treasury on local

  const Escrow = await ethers.getContractFactory("RelayPayEscrow");
  const escrow = await Escrow.deploy(
    deployer.address,
    verifierAddr,
    registryAddr,
    treasury,
    PROTOCOL_FEE_BPS,
    SETTLEMENT_DELAY,
    MIN_FULFILLMENT_WINDOW,
    MAX_FULFILLMENT_WINDOW
  );
  await escrow.waitForDeployment();
  const escrowAddr = await escrow.getAddress();
  console.log("RelayPayEscrow deployed to:", escrowAddr);

  // 4. Register a notary (the deployer for convenience on local)
  const notaryWallet = ethers.Wallet.createRandom();
  await notaryRegistry.addNotary(notaryWallet.address);
  console.log("Registered notary:", notaryWallet.address);

  console.log("\n--- Deployment Summary ---");
  console.log("NotaryRegistry:         ", registryAddr);
  console.log("EIP712PaymentVerifier:  ", verifierAddr);
  console.log("RelayPayEscrow:         ", escrowAddr);
  console.log("Notary (random wallet): ", notaryWallet.address);
  console.log("Treasury:               ", treasury);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
