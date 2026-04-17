import { execFile } from "child_process";
import { writeFile, unlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { Wallet, HDNodeWallet } from "ethers";
import {
  PaymentDetailsInput,
  signPaymentDetailsEIP712,
} from "../shared/types";

// ── TLSNotary verification ─────────────────────────────────────

export interface VerifiedPayment {
  valid: boolean;
  serverName: string;
  status: string;
  transactionId: string;
  externalReference: string;
  totalAmount: number;
  paidAmount: number;
  recipientAmount: number;
  recipientIdType: string;
  recipientIdNumber: string;
  connectionTime: string;
  error?: string;
}

/**
 * Path to the mp_verify binary. Override with MP_VERIFY_BIN env var.
 * Defaults to the release build inside the prover workspace.
 */
const MP_VERIFY_BIN =
  process.env.MP_VERIFY_BIN ||
  join(__dirname, "../../prover/target/release/examples/mp_verify");

/**
 * Verify a TLSNotary Presentation by shelling out to the Rust mp_verify
 * binary. Writes the presentation bytes to a temp file, runs mp_verify,
 * and parses the JSON output.
 *
 * Returns the parsed payment details if verification succeeds, or throws.
 */
export async function verifyPresentationReal(
  presentationBytes: Buffer,
): Promise<VerifiedPayment> {
  const tempPath = join(tmpdir(), `relaypay-pres-${randomUUID()}.tlsn`);
  try {
    await writeFile(tempPath, presentationBytes);

    const output = await new Promise<string>((resolve, reject) => {
      execFile(
        MP_VERIFY_BIN,
        [tempPath],
        { timeout: 30_000, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(`mp_verify failed: ${stderr || error.message}`));
          } else {
            resolve(stdout);
          }
        },
      );
    });

    const parsed = JSON.parse(output);

    if (!parsed.valid) {
      throw new Error(`Presentation invalid: ${parsed.error || "unknown"}`);
    }

    return {
      valid: parsed.valid,
      serverName: parsed.server_name,
      status: parsed.status,
      transactionId: parsed.transaction_id,
      externalReference: parsed.external_reference || "",
      totalAmount: Number(parsed.total_amount ?? 0),
      paidAmount: Number(parsed.paid_amount ?? 0),
      recipientAmount: Number(parsed.recipient_amount ?? 0),
      recipientIdType: parsed.recipient_id_type || "",
      recipientIdNumber: parsed.recipient_id_number || "",
      connectionTime: parsed.connection_time || "",
    };
  } finally {
    await unlink(tempPath).catch(() => {});
  }
}

/**
 * Mock TLSNotary verification. Always returns true.
 * Used when running in mock mode (e.g. e2e tests).
 */
export function verifyPresentationMock(_presentation: unknown): boolean {
  return true;
}

// ── EIP-712 signing ─────────────────────────────────────────────

export async function signPaymentDetails(
  details: PaymentDetailsInput,
  signerWallet: Wallet | HDNodeWallet,
  verifierAddress: string,
  chainId: bigint
): Promise<{ attestation: string; signature: string }> {
  return signPaymentDetailsEIP712(details, signerWallet, verifierAddress, chainId);
}
