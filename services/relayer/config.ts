export interface RelayerConfig {
  rpcUrl: string;
  relayerPrivateKey: string;
  escrowAddress: string;
  attestationServiceUrl: string;
  pollIntervalMs: number;
  mockMode: boolean;

  // ── Payout provider ──────────────────────────────────────────────
  payoutProvider: "asaas" | "mercadopago";
  payoutPollTimeoutMs: number;
  payoutPollIntervalMs: number;

  // PIX recipient key (shared across providers)
  pixKeyType: "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP";
  pixKeyValue: string;

  // ── Asaas ────────────────────────────────────────────────────────
  asaasApiKey: string;
  /** true = api-sandbox.asaas.com, false = api.asaas.com */
  asaasSandbox: boolean;

  // ── MercadoPago (kept for backward compat) ───────────────────────
  mercadoPagoAccessToken: string;
  mpOwnerIdType: "CPF" | "CNPJ";
  mpOwnerIdNumber: string;
  mercadoPagoTestMode: boolean;
  mercadoPagoAcceptProcessedOnTimeout: boolean;
}

export function loadConfig(overrides?: Partial<RelayerConfig>): RelayerConfig {
  const mercadoPagoTestMode = process.env.MERCADO_PAGO_TEST_MODE !== "false";

  const testToken = process.env.MERCADO_PAGO_ACCESS_TOKEN_TEST || "";
  const prodToken = process.env.MERCADO_PAGO_ACCESS_TOKEN || "";
  const mercadoPagoAccessToken = mercadoPagoTestMode
    ? testToken || prodToken
    : prodToken || testToken;

  const rawTimeout = parseInt(
    process.env.PAYOUT_POLL_TIMEOUT_MS ||
    process.env.MERCADO_PAGO_POLL_TIMEOUT_MS ||
    "",
    10,
  );
  const payoutPollTimeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 60_000;

  return {
    rpcUrl: process.env.RPC_URL || "http://127.0.0.1:8545",
    relayerPrivateKey: process.env.RELAYER_PRIVATE_KEY || "",
    escrowAddress: process.env.ESCROW_ADDRESS || "",
    attestationServiceUrl: process.env.ATTESTATION_URL || "http://127.0.0.1:3001",
    pollIntervalMs: parseInt(process.env.POLL_INTERVAL_MS || "2000", 10),
    mockMode: process.env.MOCK_MODE !== "false",

    payoutProvider: ((process.env.PAYOUT_PROVIDER || "asaas").toLowerCase() as "asaas" | "mercadopago"),
    payoutPollTimeoutMs,
    payoutPollIntervalMs: parseInt(
      process.env.PAYOUT_POLL_INTERVAL_MS ||
      process.env.MERCADO_PAGO_POLL_INTERVAL_MS ||
      "3000",
      10,
    ),

    pixKeyType: (process.env.PIX_KEY_TYPE as RelayerConfig["pixKeyType"]) || "EVP",
    pixKeyValue: process.env.PIX_KEY || "",

    asaasApiKey: process.env.ASAAS_API_KEY || "",
    asaasSandbox: process.env.ASAAS_SANDBOX !== "false",

    mercadoPagoAccessToken,
    mpOwnerIdType: (process.env.MP_OWNER_ID_TYPE as "CPF" | "CNPJ") || "CPF",
    mpOwnerIdNumber: process.env.MP_OWNER_ID_NUMBER || "",
    mercadoPagoTestMode,
    mercadoPagoAcceptProcessedOnTimeout:
      process.env.MERCADO_PAGO_ACCEPT_PROCESSED_ON_TIMEOUT === "true",

    ...overrides,
  };
}

/**
 * Minimal ABI containing only the functions and events the relayer needs.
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
