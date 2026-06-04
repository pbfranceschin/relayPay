# RelayPay — Payout Provider Refactor Plan

## Motivation

MercadoPago's Payouts API (`POST /v1/transaction-intents/process`) requires per-integrator RSA key registration and human-gated onboarding — a friction wall for every new relayer. **Asaas** offers the same PIX payout capability via a simple API-key endpoint (`POST /v3/transfers`) with self-serve automated KYC (CPF + selfie, hours not weeks). The protocol should be provider-agnostic so relayers can pick whichever payout provider they can onboard to.

## Current architecture (before refactor)

```
services/
  shared/
    mercadopago.ts     # sendPixPayout, getTransactionStatus, waitForPayoutSettlement
    prover.ts          # orchestrates Rust mp_prove + mp_present binaries
    types.ts           # EIP-712 types
  relayer/
    agent.ts           # realFiatPayment() calls mercadopago directly
    config.ts          # MP-specific env vars (access token, test mode, owner ID, poll config)
  attestation/
    server.ts          # /attest-presentation validates serverName === "api.mercadopago.com"
    signer.ts          # verifyPresentationReal calls Rust mp_verify binary

prover/crates/examples/mercadopago/
    prove.rs           # MPC-TLS GET to api.mercadopago.com/v1/transaction-intents/{id}
    present.rs         # selective disclosure (hides auth header, reveals response JSON)
    verify.rs          # verifies Presentation, checks server, parses JSON, prints payment details

scripts/
    live-pix-run.ts    # end-to-end test script (hardcoded to MP)
```

Everything is hardwired to MercadoPago — the API client, the Rust prover (server name, URL path, JSON schema), and the attestation service (server name validation, status field expectations).

## Target architecture (after refactor)

### 1. TypeScript: provider-agnostic payout interface

```
services/shared/payout/
    types.ts           # PayoutProvider interface + shared types
    asaas.ts           # Asaas implementation (NEW, default)
    mercadopago.ts     # MP implementation (existing code, adapted to interface)
    index.ts           # factory: reads PAYOUT_PROVIDER env var, returns provider instance
```

**`PayoutProvider` interface** (in `types.ts`):

```typescript
export interface PayoutRequest {
  amount: number;              // in BRL (reais), e.g. 0.50
  pixKeyType: "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP";
  pixKeyValue: string;
  externalReference: string;
  description?: string;
}

export interface PayoutResult {
  id: string;                  // provider's transaction ID
  status: string;              // provider-native status string
  providerName: string;        // "asaas" | "mercadopago"
  apiHost: string;             // TLS server name for TLSNotary (e.g. "api.asaas.com")
  statusEndpoint: string;      // full URL path the prover will GET for attestation
  raw: Record<string, unknown>;
}

export interface PayoutStatusResult {
  id: string;
  status: string;
  isTerminalSuccess: boolean;  // true when funds confirmed delivered
  isTerminalFailure: boolean;  // true when failed/cancelled/expired
  raw: Record<string, unknown>;
}

export interface PayoutProvider {
  readonly name: string;       // "asaas" | "mercadopago"
  readonly apiHost: string;    // for TLSNotary server name check

  sendPayout(req: PayoutRequest): Promise<PayoutResult>;
  getStatus(transactionId: string): Promise<PayoutStatusResult>;
  waitForSettlement(transactionId: string, opts?: WaitOpts): Promise<PayoutStatusResult>;
}

export interface WaitOpts {
  timeoutMs?: number;
  pollIntervalMs?: number;
}
```

**Asaas adapter** (`asaas.ts`):

| Aspect | Detail |
|---|---|
| API base | `https://api.asaas.com` (prod), `https://api-sandbox.asaas.com` (sandbox) |
| Auth | `access_token` header with API key |
| Send | `POST /v3/transfers` with `{ value, pixAddressKey, pixAddressKeyType, externalReference, description }` |
| Status | `GET /v3/transfers/{id}` |
| Terminal success | `status === "DONE"` |
| Terminal failure | `status === "FAILED"` or `status === "CANCELLED"` |
| TLS host | `api.asaas.com` (or `api-sandbox.asaas.com` for test) |

**MercadoPago adapter** (`mercadopago.ts`) — existing code reshaped to conform to the interface. No behavior change, just wrapping `sendPixPayout`/`getTransactionStatus`/`waitForPayoutSettlement` behind the `PayoutProvider` methods. Keep all the MP-specific headers (`X-signature`, `X-Test-Token`, owner ID) inside this module.

**Factory** (`index.ts`):

```typescript
// PAYOUT_PROVIDER=asaas (default) | mercadopago
export function createPayoutProvider(): PayoutProvider { ... }
```

### 2. Relayer agent changes

- `services/relayer/config.ts`: replace MP-specific fields with provider-agnostic ones + provider-specific blocks:
  ```
  PAYOUT_PROVIDER=asaas              # or mercadopago
  ASAAS_API_KEY=...                  # for asaas
  ASAAS_SANDBOX=true                 # true = api-sandbox.asaas.com
  MERCADO_PAGO_ACCESS_TOKEN=...      # for mercadopago (kept)
  # ... other MP vars kept for backward compat
  ```
- `services/relayer/agent.ts`:
  - `realFiatPayment()` receives a `PayoutProvider` instead of the current `mpConfig` bag.
  - Calls `provider.sendPayout(...)` → `provider.waitForSettlement(...)`.
  - Gets `result.apiHost` and `result.id` to pass to the TLSNotary prover.
  - The prover is told which provider to attest (determines which Rust binary to call and what server to connect to).

### 3. Rust TLSNotary prover — Asaas variant

New files in `prover/crates/examples/asaas/`:

| Binary | What it does |
|---|---|
| `asaas_prove.rs` | MPC-TLS GET to `api.asaas.com/v3/transfers/{id}` (or `api-sandbox.asaas.com`), produces `.attestation.tlsn` + `.secrets.tlsn`. Same pattern as `mp_prove.rs` but different server, path, auth header (`access_token` instead of `Authorization: Bearer`). |
| `asaas_present.rs` | Selective disclosure: hide `access_token` header; reveal request target, host, and full response body JSON. Same pattern as `mp_present.rs`. |
| `asaas_verify.rs` | Verify Presentation, check server is `api.asaas.com`, parse Asaas transfer JSON (extract `id`, `status`, `value`, `pixAddressKey`, `type`), print structured output. Same pattern as `mp_verify.rs`. |

Add `[[example]]` entries to `prover/crates/examples/Cargo.toml`.

### 4. TypeScript prover orchestration

- `services/shared/prover.ts`: extend `createPresentation()` to accept a `provider` parameter that selects the correct binary set (`mp_prove`/`mp_present` vs `asaas_prove`/`asaas_present`).
- Environment: pass `ASAAS_API_KEY` + `ASAAS_TRANSFER_ID` + `ASAAS_SANDBOX` (or the MP equivalents) to the Rust binary depending on provider.

### 5. Attestation service

- `services/attestation/signer.ts`: `verifyPresentationReal()` already calls the Rust `mp_verify` binary. Extend to select `asaas_verify` or `mp_verify` based on a parameter (or auto-detect from the Presentation's server name).
- `services/attestation/server.ts`:
  - `/attest-presentation` currently hardcodes `serverName !== MERCADOPAGO_API_HOST`. Change to accept a set of allowed hosts: `{ "api.mercadopago.com", "api.asaas.com" }`.
  - Status validation: currently checks `approved | processed`. Make it provider-aware — for Asaas, success = `DONE`.

### 6. Updated `.env` template

```bash
# =========================
# Payout Provider
# =========================
PAYOUT_PROVIDER=asaas               # asaas | mercadopago

# --- Asaas ---
ASAAS_API_KEY=...                   # from Asaas dashboard (Settings > API Keys)
ASAAS_SANDBOX=true                  # true = sandbox, false = production

# --- MercadoPago (alternative) ---
MERCADO_PAGO_ACCESS_TOKEN_TEST=...
MERCADO_PAGO_ACCESS_TOKEN=...
MERCADO_PAGO_TEST_MODE=true
PIX_KEY=...
PIX_KEY_TYPE=PHONE
MP_OWNER_ID_TYPE=CPF
MP_OWNER_ID_NUMBER=...

# --- Common ---
PIX_KEY=+5521964614862              # shared across providers (recipient key)
PIX_KEY_TYPE=PHONE
```

### 7. Scripts

- `scripts/live-pix-run.ts`: make provider-aware. Read `PAYOUT_PROVIDER`, instantiate correct provider, run the flow.
- Add npm scripts: `prover:build:asaas`, `prover:prove:asaas`, etc.

## File change summary

| File | Action |
|---|---|
| `services/shared/payout/types.ts` | **NEW** — interface + shared types |
| `services/shared/payout/asaas.ts` | **NEW** — Asaas adapter |
| `services/shared/payout/mercadopago.ts` | **MOVE+ADAPT** from `services/shared/mercadopago.ts` |
| `services/shared/payout/index.ts` | **NEW** — factory |
| `services/shared/mercadopago.ts` | **DELETE** (moved) |
| `services/shared/prover.ts` | **MODIFY** — provider-aware binary selection |
| `services/relayer/config.ts` | **MODIFY** — add Asaas env vars, keep MP vars |
| `services/relayer/agent.ts` | **MODIFY** — use `PayoutProvider` interface |
| `services/attestation/server.ts` | **MODIFY** — multi-provider host validation, status checks |
| `services/attestation/signer.ts` | **MODIFY** — select verify binary by provider |
| `prover/crates/examples/asaas/prove.rs` | **NEW** |
| `prover/crates/examples/asaas/present.rs` | **NEW** |
| `prover/crates/examples/asaas/verify.rs` | **NEW** |
| `prover/crates/examples/Cargo.toml` | **MODIFY** — add asaas example entries |
| `scripts/live-pix-run.ts` | **MODIFY** — provider-aware |
| `.env` | **MODIFY** — add Asaas vars |
| `package.json` | **MODIFY** — add asaas prover scripts |

## Key decisions already made

- **Asaas is the default provider** (`PAYOUT_PROVIDER=asaas`). MP stays as an alternative.
- **TLSNotary prover runs in-process notary** (same as current MP prover — fine for demo, not production trust model).
- **Status mapping**: Asaas `DONE` = success, `FAILED`/`CANCELLED` = failure. MP `approved` = success, `processed` = test-only success.
- **Keep MP code** as a second provider for anyone who already has the integrator onboarding done.
- The `PayoutProvider` interface intentionally exposes `apiHost` so the relayer can pass it through to the prover and the attestation service can validate against it.

## Asaas API reference (for implementation)

- **Send PIX**: `POST /v3/transfers` — body: `{ value, pixAddressKey, pixAddressKeyType, description, externalReference }`. Auth: `access_token: <key>` header.
- **Check status**: `GET /v3/transfers/{id}` — same auth. Returns `{ id, status, value, type, ... }`. Statuses: `PENDING → BANK_PROCESSING → DONE` (success) or `FAILED` / `CANCELLED`.
- **Sandbox**: `https://api-sandbox.asaas.com` — same endpoints, simulated PIX.
- **Production**: `https://api.asaas.com`.

## What the user needs to do before the live test

1. **Sign up at asaas.com** — CPF + docs + selfie. Usually approved within hours.
2. **Get an API key** from Settings → API Keys → create a key with `TRANSFER:WRITE` permission.
3. **Deposit R$5** into the Asaas account (PIX in from any bank).
4. **Set `ASAAS_API_KEY` in `.env`**, flip `ASAAS_SANDBOX=false` for a real-money test.

## Execution order for the implementer

1. Create `services/shared/payout/types.ts` (interface).
2. Create `services/shared/payout/asaas.ts`.
3. Move + adapt `services/shared/mercadopago.ts` → `services/shared/payout/mercadopago.ts`.
4. Create `services/shared/payout/index.ts` (factory).
5. Update `services/relayer/config.ts` and `agent.ts`.
6. Update `services/attestation/server.ts` and `signer.ts`.
7. Update `services/shared/prover.ts`.
8. Create Rust prover binaries for Asaas (`asaas_prove.rs`, `asaas_present.rs`, `asaas_verify.rs`).
9. Update `Cargo.toml`, `package.json`, `.env`.
10. Update `scripts/live-pix-run.ts`.
11. Run mock e2e (`services/integration/e2e.ts`) to confirm nothing broke.
12. Build Rust binaries (`npm run prover:build`).
13. (After user has Asaas account) Run live PIX test.