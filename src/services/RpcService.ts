import { ChainId } from '@dcl/schemas/dist/dapps/chain-id'
import { JsonRpcProvider, StaticJsonRpcProvider, getNetwork } from '@ethersproject/providers'

import { getEnvironmentChainId } from '../helpers'

export const ENVIRONMENT_RPC_TIMEOUT_MS = 10_000

export default class RpcService {
  static async getBlockNumber(): Promise<number> {
    try {
      const url = this.getRpcUrl()
      const provider = new JsonRpcProvider(url)
      const block = await provider.getBlock('latest')
      return block.number
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (err: any) {
      throw new Error("Couldn't get the latest block: " + err.message, err)
    }
  }

  public static getRpcUrl(chainId?: ChainId) {
    const network = getNetwork(Number(chainId) || Number(getEnvironmentChainId()))

    const networkName = network.name === 'homestead' ? 'mainnet' : network.name
    return process.env.RPC_PROVIDER_URL + networkName
  }

  /**
   * Provider for Ethereum mainnet, where the vestings are whatever network this deployment runs on. As the network
   * is given up front, ethers does not ask for it again before every call, and a call that hangs fails after
   * ENVIRONMENT_RPC_TIMEOUT_MS instead of 120 s.
   */
  public static getMainnetProvider() {
    return new StaticJsonRpcProvider(
      { url: this.getRpcUrl(ChainId.ETHEREUM_MAINNET), timeout: ENVIRONMENT_RPC_TIMEOUT_MS },
      ChainId.ETHEREUM_MAINNET
    )
  }

  /**
   * Provider for the Ethereum network this deployment runs on (GATSBY_DEFAULT_CHAIN_ID), for request
   * paths such as webhooks. The network is given up front, so no eth_chainId/net_version detection
   * call is made, and each request fails fast instead of using ethers' defaults (120 s timeout and up
   * to 12 backed-off retries on HTTP 429), which can hold a request open for minutes.
   *
   * Each call is bounded by ENVIRONMENT_RPC_TIMEOUT_MS (10 s), so a caller that makes two calls in a
   * row (the delegation webhook does when the payload has no block hash) can be held about 20 s.
   */
  public static getEnvironmentProvider() {
    return new StaticJsonRpcProvider(
      {
        url: this.getRpcUrl(),
        timeout: ENVIRONMENT_RPC_TIMEOUT_MS,
        // An HTTP 429 fails the call at once. throttleLimit alone is not enough: on the first attempt
        // ethers v5 still stalls (for the Retry-After seconds, if the server sends them) before giving
        // up. Returning false from throttleCallback skips that stall, and throttleLimit: 1 keeps a
        // second request from ever being sent. The webhook caller is retried by Alchemy instead.
        throttleLimit: 1,
        throttleCallback: async () => false,
      },
      Number(getEnvironmentChainId())
    )
  }
}
