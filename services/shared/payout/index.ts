import { PayoutProvider } from "./types";
import { AsaasProvider } from "./asaas";
import { MercadoPagoProvider } from "./mercadopago";

export function createPayoutProvider(): PayoutProvider {
  const providerName = (process.env.PAYOUT_PROVIDER || "asaas").toLowerCase();

  if (providerName === "mercadopago") {
    const testMode = process.env.MERCADO_PAGO_TEST_MODE !== "false";
    const testToken = process.env.MERCADO_PAGO_ACCESS_TOKEN_TEST || "";
    const prodToken = process.env.MERCADO_PAGO_ACCESS_TOKEN || "";
    const accessToken = testMode ? (testToken || prodToken) : (prodToken || testToken);
    return new MercadoPagoProvider({
      accessToken,
      ownerIdType: (process.env.MP_OWNER_ID_TYPE as "CPF" | "CNPJ") || "CPF",
      ownerIdNumber: process.env.MP_OWNER_ID_NUMBER || "",
      testMode,
    });
  }

  return new AsaasProvider({
    apiKey: process.env.ASAAS_API_KEY || "",
    sandbox: process.env.ASAAS_SANDBOX !== "false",
  });
}

export type { PayoutProvider, PayoutRequest, PayoutResult, PayoutStatusResult, WaitOpts } from "./types";
export { AsaasProvider } from "./asaas";
export { MercadoPagoProvider, MERCADOPAGO_API_HOST } from "./mercadopago";
