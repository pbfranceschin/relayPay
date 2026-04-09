import express, { Request, Response } from "express";
import { Wallet } from "ethers";
import { verifyPresentation, signPaymentDetails } from "./signer";
import { PaymentDetailsInput } from "../shared/types";

// ── Configuration ───────────────────────────────────────────────

const PORT = parseInt(process.env.ATTESTATION_PORT || "3001", 10);
const WITNESS_PRIVATE_KEY = process.env.WITNESS_PRIVATE_KEY;
const VERIFIER_ADDRESS = process.env.VERIFIER_ADDRESS;
const CHAIN_ID = process.env.CHAIN_ID;

function isBytes32Hex(v: unknown): v is string {
  return typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
}

// ── Server factory (allows programmatic use in tests) ───────────

export function createServer(opts: {
  witnessWallet: Wallet;
  verifierAddress: string;
  chainId: bigint;
}) {
  const app = express();
  app.use(express.json());

  app.post("/attest", async (req: Request, res: Response) => {
    try {
      const { serverIdentity, paymentMethod, fiatAmount, fiatRecipient, transactionId, presentation } = req.body;

      // Validate required fields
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

      // Mock TLSNotary verification
      if (!verifyPresentation(presentation)) {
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
      console.error("[attestation] Error:", message);
      res.status(500).json({ error: message });
    }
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
  });
}
