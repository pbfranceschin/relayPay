import { config as loadEnv } from "dotenv";
import { ethers } from "hardhat";

loadEnv();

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
  const PROTOCOL_FEE_BPS = 30;
  const SETTLEMENT_DELAY = 0;
  const MIN_FULFILLMENT_WINDOW = 30 * 60;
  const MAX_FULFILLMENT_WINDOW = 24 * 60 * 60;
  const treasury = deployer.address;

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

  // 4. Register notary for EIP-712 witness (derived from WITNESS_PRIVATE_KEY
  //    so attestation service and on-chain registry always match). Idempotent.
  const witnessKey = process.env.WITNESS_PRIVATE_KEY?.trim();
  let notaryAddr: string;
  let notarySource: string;

  if (witnessKey) {
    try {
      notaryAddr = new ethers.Wallet(witnessKey).address;
      notarySource = "WITNESS_PRIVATE_KEY";
    } catch {
      console.warn(
        "WITNESS_PRIVATE_KEY is set but invalid; falling back to deployer."
      );
      notaryAddr = deployer.address;
      notarySource = "deployer (invalid WITNESS_PRIVATE_KEY)";
    }
  } else {
    notaryAddr = deployer.address;
    notarySource = "deployer (WITNESS_PRIVATE_KEY unset)";
    console.log(
      "(Tip: set WITNESS_PRIVATE_KEY in .env to bind the attestation witness to the registry.)"
    );
  }

  const alreadyRegistered = await notaryRegistry.isNotary(notaryAddr);
  if (alreadyRegistered) {
    console.log(`Notary already registered: ${notaryAddr} [${notarySource}]`);
  } else {
    await notaryRegistry.addNotary(notaryAddr);
    console.log(`Registered notary: ${notaryAddr} [${notarySource}]`);
  }

  const chainId = (await ethers.provider.getNetwork()).chainId;

  console.log("\n--- Deployment Summary ---");
  console.log("NotaryRegistry:         ", registryAddr);
  console.log("EIP712PaymentVerifier:  ", verifierAddr);
  console.log("RelayPayEscrow:         ", escrowAddr);
  console.log("Registered notary:      ", notaryAddr);
  console.log("Treasury:               ", treasury);
  console.log("\n--- Suggested .env (localhost) ---");
  console.log(`ESCROW_ADDRESS=${escrowAddr}`);
  console.log(`VERIFIER_ADDRESS=${verifierAddr}`);
  console.log(`CHAIN_ID=${chainId.toString()}`);
  if (!witnessKey) {
    console.log("WITNESS_PRIVATE_KEY=<set this; must resolve to the registered notary>");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
