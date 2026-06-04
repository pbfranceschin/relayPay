import { config as loadEnv } from "dotenv";
import type { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";

loadEnv();

const pick = (...keys: string[]) =>
  keys.flatMap((k) => (process.env[k] ? [process.env[k]!] : []));

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "cancun",
    },
  },
  networks: {
    sepolia: {
      url: process.env.SEPOLIA_RPC_URL ?? "",
      // [0] = depositor (deployer, holds USDC), [1] = relayer
      accounts: pick("DEPLOYER_PRIVATE_KEY", "RELAYER_PRIVATE_KEY"),
      chainId: 11155111,
    },
  },
  etherscan: {
    apiKey: process.env.ETHERSCAN_API_KEY ?? "",
  },
  sourcify: {
    enabled: false,
  },
};

export default config;
