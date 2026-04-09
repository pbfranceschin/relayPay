export interface RelayerConfig {
  rpcUrl: string;
  relayerPrivateKey: string;
  escrowAddress: string;
  attestationServiceUrl: string;
  pollIntervalMs: number;
}

export function loadConfig(overrides?: Partial<RelayerConfig>): RelayerConfig {
  return {
    rpcUrl: process.env.RPC_URL || "http://127.0.0.1:8545",
    relayerPrivateKey: process.env.RELAYER_PRIVATE_KEY || "",
    escrowAddress: process.env.ESCROW_ADDRESS || "",
    attestationServiceUrl: process.env.ATTESTATION_URL || "http://127.0.0.1:3001",
    pollIntervalMs: parseInt(process.env.POLL_INTERVAL_MS || "2000", 10),
    ...overrides,
  };
}

/**
 * Minimal ABI containing only the functions and events the relayer needs.
 * This lets the agent run standalone without importing Hardhat artifacts.
 */
export const ESCROW_ABI = [
  "event OrderCreated(uint256 indexed orderId, address indexed depositor, address token, uint256 amount, uint256 fiatAmount, bytes32 fiatRecipient, bytes32 paymentMethod, uint256 claimDeadline, uint256 fulfillmentWindow)",
  "event OrderClaimed(uint256 indexed orderId, address indexed relayer, uint256 fulfillmentDeadline)",
  "event OrderProven(uint256 indexed orderId, bytes32 transactionId, uint256 attestationTimestamp)",
  "event OrderSettled(uint256 indexed orderId, address indexed relayer, uint256 relayerPayout, uint256 protocolFee)",
  "function nextOrderId() view returns (uint256)",
  "function orders(uint256) view returns (address depositor, address token, uint256 amount, uint256 fiatAmount, bytes32 fiatRecipient, bytes32 paymentMethod, uint256 claimDeadline, uint256 fulfillmentDeadline, uint256 fulfillmentWindow, address relayer, uint256 attestationTimestamp, uint8 status, bytes32 transactionId)",
  "function claimOrder(uint256 orderId)",
  "function submitProof(uint256 orderId, bytes attestation, bytes notarySignature)",
  "function finalizeSettlement(uint256 orderId)",
];
