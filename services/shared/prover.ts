import { execFile } from "child_process";
import { readFile, unlink, mkdir } from "fs/promises";
import { join } from "path";

const PROVER_DIR = process.env.PROVER_DIR || join(__dirname, "../../prover");
const BIN_DIR = join(PROVER_DIR, "target/release/examples");

export interface ProverConfig {
  accessToken: string;
  transactionId: string;
  testMode?: boolean;
  notarySigningKey?: string;
  workDir?: string;
}

function runBinary(
  bin: string,
  args: string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs = 120_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const fullEnv = { ...process.env, ...env };
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, cwd, env: fullEnv },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`${bin} failed: ${stderr || error.message}`));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

/**
 * Run the full TLSNotary prove + present pipeline.
 *
 * 1. mp_prove: MPC-TLS GET to MercadoPago, produces .attestation.tlsn + .secrets.tlsn
 * 2. mp_present: builds a Presentation with selective disclosure
 *
 * Returns the raw Presentation bytes.
 */
export async function createPresentation(
  config: ProverConfig,
): Promise<Buffer> {
  const workDir = config.workDir || join(PROVER_DIR, ".workdir");
  await mkdir(workDir, { recursive: true });

  const attestationFile = join(workDir, "mercadopago.attestation.tlsn");
  const secretsFile = join(workDir, "mercadopago.secrets.tlsn");
  const presentationFile = join(workDir, "mercadopago.presentation.tlsn");

  const env: Record<string, string> = {
    MP_ACCESS_TOKEN: config.accessToken,
    MP_TRANSACTION_ID: config.transactionId,
    MP_TEST_MODE: config.testMode !== false ? "true" : "false",
    RUST_LOG: process.env.RUST_LOG || "info",
  };

  if (config.notarySigningKey) {
    env.NOTARY_SIGNING_KEY = config.notarySigningKey;
  }

  console.log(`  [prover] Running mp_prove for tx=${config.transactionId}...`);
  await runBinary(join(BIN_DIR, "mp_prove"), [], env, workDir);
  console.log(`  [prover] Attestation created`);

  console.log(`  [prover] Running mp_present...`);
  await runBinary(join(BIN_DIR, "mp_present"), [], {}, workDir);
  console.log(`  [prover] Presentation created`);

  const presentation = await readFile(presentationFile);

  // Clean up temp files.
  await Promise.all([
    unlink(attestationFile).catch(() => {}),
    unlink(secretsFile).catch(() => {}),
    unlink(presentationFile).catch(() => {}),
  ]);

  return presentation;
}
