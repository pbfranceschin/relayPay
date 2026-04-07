import { ethers } from "hardhat";
import { HDNodeWallet, Wallet } from "ethers";

export interface PaymentDetailsInput {
  serverIdentity: string;
  paymentMethod: string;
  fiatAmount: bigint;
  fiatRecipient: string;
  transactionId: string;
}

/**
 * ABI-encode a PaymentDetails struct and sign it with the given wallet,
 * matching the format expected by SimplePaymentVerifier.
 */
export async function createAttestation(
  details: PaymentDetailsInput,
  signer: HDNodeWallet | Wallet
) {
  const attestation = ethers.AbiCoder.defaultAbiCoder().encode(
    ["tuple(bytes32,bytes32,uint256,bytes32,bytes32)"],
    [[
      details.serverIdentity,
      details.paymentMethod,
      details.fiatAmount,
      details.fiatRecipient,
      details.transactionId,
    ]]
  );

  const hash = ethers.keccak256(attestation);
  const signature = await signer.signMessage(ethers.getBytes(hash));

  return { attestation, signature };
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
