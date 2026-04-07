import { ethers } from "hardhat";
import { HDNodeWallet, Wallet } from "ethers";

export interface PaymentDetailsInput {
  serverIdentity: string;
  paymentMethod: string;
  fiatAmount: bigint;
  fiatRecipient: string;
  transactionId: string;
}

// ── SimplePaymentVerifier (eth_sign) ────────────────────────────

/**
 * ABI-encode a PaymentDetails struct and sign it with the given wallet,
 * matching the format expected by SimplePaymentVerifier.
 */
export async function createAttestation(
  details: PaymentDetailsInput,
  signer: HDNodeWallet | Wallet
) {
  const attestation = encodePaymentDetails(details);

  const hash = ethers.keccak256(attestation);
  const signature = await signer.signMessage(ethers.getBytes(hash));

  return { attestation, signature };
}

// ── EIP712PaymentVerifier ───────────────────────────────────────

const EIP712_DOMAIN_NAME = "RelayPayVerifier";
const EIP712_DOMAIN_VERSION = "1";

const EIP712_TYPES = {
  PaymentDetails: [
    { name: "serverIdentity", type: "bytes32" },
    { name: "paymentMethod", type: "bytes32" },
    { name: "fiatAmount", type: "uint256" },
    { name: "fiatRecipient", type: "bytes32" },
    { name: "transactionId", type: "bytes32" },
  ],
};

/**
 * ABI-encode a PaymentDetails struct and sign it as EIP-712 typed data,
 * matching the format expected by EIP712PaymentVerifier.
 */
export async function createEIP712Attestation(
  details: PaymentDetailsInput,
  signer: HDNodeWallet | Wallet,
  verifierAddress: string,
  chainId: bigint
) {
  const attestation = encodePaymentDetails(details);

  const domain = {
    name: EIP712_DOMAIN_NAME,
    version: EIP712_DOMAIN_VERSION,
    chainId,
    verifyingContract: verifierAddress,
  };

  const value = {
    serverIdentity: details.serverIdentity,
    paymentMethod: details.paymentMethod,
    fiatAmount: details.fiatAmount,
    fiatRecipient: details.fiatRecipient,
    transactionId: details.transactionId,
  };

  const signature = await signer.signTypedData(domain, EIP712_TYPES, value);

  return { attestation, signature };
}

// ── Shared helpers ──────────────────────────────────────────────

function encodePaymentDetails(details: PaymentDetailsInput): string {
  return ethers.AbiCoder.defaultAbiCoder().encode(
    ["tuple(bytes32,bytes32,uint256,bytes32,bytes32)"],
    [[
      details.serverIdentity,
      details.paymentMethod,
      details.fiatAmount,
      details.fiatRecipient,
      details.transactionId,
    ]]
  );
}

/** Generate sample PaymentDetails values for testing. */
export function samplePaymentDetails(overrides?: Partial<PaymentDetailsInput>): PaymentDetailsInput {
  return {
    serverIdentity: ethers.keccak256(ethers.toUtf8Bytes("api.mercadopago.com")),
    paymentMethod: ethers.keccak256(ethers.toUtf8Bytes("mercadopago-pix")),
    fiatAmount: 100_00n, // R$100.00 in centavos
    fiatRecipient: ethers.keccak256(ethers.toUtf8Bytes("recipient@pix.com")),
    transactionId: ethers.keccak256(ethers.toUtf8Bytes("tx-001")),
    ...overrides,
  };
}
