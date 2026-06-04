import express, { Request, Response } from "express";
import { ethers, Wallet } from "ethers";
import { config as loadEnv } from "dotenv";
import {
  verifyPresentationMock,
  verifyPresentationReal,
  signPaymentDetails,
} from "./signer";
import { PaymentDetailsInput } from "../shared/types";

loadEnv();

// ── Configuration ───────────────────────────────────────────────

const PORT = parseInt(process.env.ATTESTATION_PORT || "3001", 10);
const WITNESS_PRIVATE_KEY = process.env.WITNESS_PRIVATE_KEY;
const VERIFIER_ADDRESS = process.env.VERIFIER_ADDRESS;
const CHAIN_ID = process.env.CHAIN_ID;

/** If true, only `approved` is accepted from MP (stricter for production). */
const MP_ATTESTATION_REQUIRE_APPROVED =
  process.env.MP_ATTESTATION_REQUIRE_APPROVED === "true";

const ALLOWED_HOSTS = new Set([
  "api.mercadopago.com",
  "api.asaas.com",
  "api-sandbox.asaas.com",
]);

function isBytes32Hex(v: unknown): v is string {
  return typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
}

function isTerminalSuccess(serverName: string, status: string): boolean {
  if (serverName === "api.mercadopago.com") {
    if (MP_ATTESTATION_REQUIRE_APPROVED) return status === "approved";
    return status === "approved" || status === "processed";
  }
  // Asaas (prod or sandbox)
  return status === "DONE";
}

// ── Server factory ──────────────────────────────────────────────

export function createServer(opts: {
  witnessWallet: Wallet;
  verifierAddress: string;
  chainId: bigint;
}) {
  const app = express();
  app.use(express.json({ limit: "10mb" }));

  // ── Legacy endpoint: mock mode ────────────────────────────────
  app.post("/attest", async (req: Request, res: Response) => {
    try {
      const {
        serverIdentity,
        paymentMethod,
        fiatAmount,
        fiatRecipient,
        transactionId,
        presentation,
      } = req.body;

      if (!isBytes32Hex(serverIdentity)) {
        res.status(400).json({ error: "serverIdentity must be a bytes32 hex string" });
        return;
      }
      if (!isBytes32Hex(paymentMethod)) {
        res.status(400).json({ error: "paymentMethod must be a bytes32 hex string" });
        return;
      }
      if (fiatAmount === undefined || fiatAmount === null) {
        res.status(400).json({ error: "fiatAmount is required" });
        return;
      }
      if (!isBytes32Hex(fiatRecipient)) {
        res.status(400).json({ error: "fiatRecipient must be a bytes32 hex string" });
        return;
      }
      if (!isBytes32Hex(transactionId)) {
        res.status(400).json({ error: "transactionId must be a bytes32 hex string" });
        return;
      }

      if (!verifyPresentationMock(presentation)) {
        res.status(400).json({ error: "TLSNotary presentation verification failed" });
        return;
      }

      const details: PaymentDetailsInput = {
        serverIdentity,
        paymentMethod,
        fiatAmount: BigInt(fiatAmount),
        fiatRecipient,
        transactionId,
      };

      const { attestation, signature } = await signPaymentDetails(
        details,
        opts.witnessWallet,
        opts.verifierAddress,
        opts.chainId
      );

      res.json({ attestation, signature });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[attestation] /attest error:", message);
      res.status(500).json({ error: message });
    }
  });

  // ── New endpoint: real TLSNotary presentation verification ────
  app.post("/attest-presentation", async (req: Request, res: Response) => {
    try {
      const { presentation, paymentMethod, provider = "mercadopago" } = req.body;

      if (!presentation || typeof presentation !== "string") {
        res.status(400).json({ error: "presentation (base64) is required" });
        return;
      }
      if (!isBytes32Hex(paymentMethod)) {
        res.status(400).json({ error: "paymentMethod must be a bytes32 hex string" });
        return;
      }
      if (provider !== "mercadopago" && provider !== "asaas") {
        res.status(400).json({ error: "provider must be 'mercadopago' or 'asaas'" });
        return;
      }

      console.log(`[attestation] Verifying TLSNotary presentation (provider=${provider})...`);
      const presentationBuf = Buffer.from(presentation, "base64");
      const verified = await verifyPresentationReal(presentationBuf, provider);

      console.log(
        `[attestation] Verified: server=${verified.serverName} ` +
        `status=${verified.status} tx=${verified.transactionId} ` +
        `amount=${verified.totalAmount}`
      );

      if (!ALLOWED_HOSTS.has(verified.serverName)) {
        res.status(400).json({
          error: `Server not allowed: ${verified.serverName}. Allowed: ${[...ALLOWED_HOSTS].join(", ")}`,
        });
        return;
      }

      if (!isTerminalSuccess(verified.serverName, verified.status)) {
        res.status(400).json({
          error: `Payment not settled: server=${verified.serverName} status=${verified.status}`,
        });
        return;
      }

      const serverIdentity = ethers.keccak256(ethers.toUtf8Bytes(verified.serverName));
      const fiatRecipient = ethers.keccak256(ethers.toUtf8Bytes(verified.recipientIdNumber));
      const transactionId = ethers.keccak256(ethers.toUtf8Bytes(verified.transactionId));
      const fiatAmount = BigInt(Math.round(verified.totalAmount * 100));

      const details: PaymentDetailsInput = {
        serverIdentity,
        paymentMethod,
        fiatAmount,
        fiatRecipient,
        transactionId,
      };

      const { attestation, signature } = await signPaymentDetails(
        details,
        opts.witnessWallet,
        opts.verifierAddress,
        opts.chainId
      );

      res.json({
        attestation,
        signature,
        verified: {
          serverName: verified.serverName,
          status: verified.status,
          transactionId: verified.transactionId,
          totalAmount: verified.totalAmount,
          recipientIdNumber: verified.recipientIdNumber,
        },
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[attestation] /attest-presentation error:", message);
      res.status(500).json({ error: message });
    }
  });

  // Asaas withdrawal validation webhook — responds APPROVED to every transfer request.
  // In production you'd validate the transfer details before approving.
  app.post("/withdrawal-webhook", (req: Request, res: Response) => {
    const id = req.body?.id ?? req.body?.transfer?.id ?? "unknown";
    console.log(`[webhook] Auto-approving withdrawal: ${id}`);
    res.json({ status: "APPROVED" });
  });

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok" });
  });

  return app;
}

// ── Standalone entry point ──────────────────────────────────────

if (require.main === module) {
  if (!WITNESS_PRIVATE_KEY || !VERIFIER_ADDRESS || !CHAIN_ID) {
    console.error("Required env vars: WITNESS_PRIVATE_KEY, VERIFIER_ADDRESS, CHAIN_ID");
    process.exit(1);
  }

  const wallet = new Wallet(WITNESS_PRIVATE_KEY);
  const app = createServer({
    witnessWallet: wallet,
    verifierAddress: VERIFIER_ADDRESS,
    chainId: BigInt(CHAIN_ID),
  });

  app.listen(PORT, () => {
    console.log(`[attestation] Listening on port ${PORT}`);
    console.log(`[attestation] Witness address: ${wallet.address}`);
    console.log(`[attestation] Verifier:        ${VERIFIER_ADDRESS}`);
    console.log(`[attestation] Chain ID:        ${CHAIN_ID}`);
    console.log(`[attestation] Allowed hosts:   ${[...ALLOWED_HOSTS].join(", ")}`);
    console.log(
      `[attestation] MP status mode:  ${
        MP_ATTESTATION_REQUIRE_APPROVED
          ? "strict (approved only)"
          : "lenient (approved | processed)"
      }`
    );
  });
}
