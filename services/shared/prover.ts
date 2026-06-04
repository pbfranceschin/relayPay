import { execFile } from "child_process";
import { readFile, unlink, mkdir } from "fs/promises";
import { join } from "path";

const PROVER_DIR = process.env.PROVER_DIR || join(__dirname, "../../prover");
const BIN_DIR = join(PROVER_DIR, "target/release/examples");

export interface ProverConfig {
  provider: "mercadopago" | "asaas";
  transactionId: string;
  proverEnv: Record<string, string>;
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

const PROVIDER_BINARIES = {
  mercadopago: { prove: "mp_prove", present: "mp_present", prefix: "mercadopago" },
  asaas:       { prove: "asaas_prove", present: "asaas_present", prefix: "asaas" },
} as const;

/**
 * Run the full TLSNotary prove + present pipeline for the given provider.
 *
 * 1. <provider>_prove: MPC-TLS GET to the provider API, produces attestation + secrets files
 * 2. <provider>_present: builds a Presentation with selective disclosure
 *
 * Returns the raw Presentation bytes.
 */
export async function createPresentation(config: ProverConfig): Promise<Buffer> {
  const bins = PROVIDER_BINARIES[config.provider];
  const workDir = config.workDir || join(PROVER_DIR, ".workdir");
  await mkdir(workDir, { recursive: true });

  const prefix = bins.prefix;
  const attestationFile = join(workDir, `${prefix}.attestation.tlsn`);
  const secretsFile = join(workDir, `${prefix}.secrets.tlsn`);
  const presentationFile = join(workDir, `${prefix}.presentation.tlsn`);

  const env: Record<string, string> = {
    ...config.proverEnv,
    RUST_LOG: process.env.RUST_LOG || "info",
  };

  if (config.notarySigningKey) {
    env.NOTARY_SIGNING_KEY = config.notarySigningKey;
  }

  console.log(`  [prover] Running ${bins.prove} for tx=${config.transactionId}...`);
  await runBinary(join(BIN_DIR, bins.prove), [], env, workDir);
  console.log(`  [prover] Attestation created`);

  console.log(`  [prover] Running ${bins.present}...`);
  await runBinary(join(BIN_DIR, bins.present), [], {}, workDir);
  console.log(`  [prover] Presentation created`);

  const presentation = await readFile(presentationFile);

  await Promise.all([
    unlink(attestationFile).catch(() => {}),
    unlink(secretsFile).catch(() => {}),
    unlink(presentationFile).catch(() => {}),
  ]);

  return presentation;
}
