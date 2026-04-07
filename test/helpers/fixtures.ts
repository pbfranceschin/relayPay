import { ethers } from "hardhat";

const MIN_FULFILLMENT_WINDOW = 30 * 60;        // 30 minutes
const MAX_FULFILLMENT_WINDOW = 24 * 60 * 60;   // 24 hours
const PROTOCOL_FEE_BPS = 30;                    // 0.3%
const SETTLEMENT_DELAY = 0;                     // Phase 1: immediate

export async function deployProtocolFixture() {
  const [owner, depositor, relayer, relayer2, treasury] = await ethers.getSigners();
  const notaryWallet = ethers.Wallet.createRandom();

  // Deploy NotaryRegistry
  const NotaryRegistry = await ethers.getContractFactory("NotaryRegistry");
  const notaryRegistry = await NotaryRegistry.deploy(owner.address);

  // Register the notary
  await notaryRegistry.addNotary(notaryWallet.address);

  // Deploy EIP712PaymentVerifier (production verifier)
  const Verifier = await ethers.getContractFactory("EIP712PaymentVerifier");
  const verifier = await Verifier.deploy();
  const verifierAddress = await verifier.getAddress();

  const chainId = (await ethers.provider.getNetwork()).chainId;

  // Deploy RelayPayEscrow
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

  // Deploy MockERC20 and mint tokens to depositor
  const MockERC20 = await ethers.getContractFactory("MockERC20");
  const token = await MockERC20.deploy("Mock USDC", "mUSDC");
  await token.mint(depositor.address, ethers.parseEther("1000000"));

  return {
    escrow,
    notaryRegistry,
    verifier,
    verifierAddress,
    chainId,
    token,
    owner,
    depositor,
    relayer,
    relayer2,
    treasury,
    notaryWallet,
    PROTOCOL_FEE_BPS,
    SETTLEMENT_DELAY,
    MIN_FULFILLMENT_WINDOW,
    MAX_FULFILLMENT_WINDOW,
  };
}
