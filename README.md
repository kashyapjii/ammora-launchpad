# Ammora Launchpad · GIWA Sepolia

A small static launchpad built with the **Ammora SDK** ([`@ammora-protocol/sdk@0.3.9`](https://www.npmjs.com/package/@ammora-protocol/sdk)) on **GIWA Sepolia (chain 91342)**.

**Live:** https://kashyapjii.github.io/ammora-launchpad/

## What it does

- **Live protocol state**: reads the chain, a confirmed snapshot block (`resolveAmmoraFinalizedHead`), verifies the V4 core bindings on-chain (`verifyAmmoraV4CoreAtBlock`) and counts registered launch Configs (`getAmmoraV4NextConfigId`).
- **Launch**: pick a reviewed launch Config (`getAmmoraV4ConfigAtBlock`), enter name / symbol / description / image, then
  preview the unsigned plan (`buildCreateAmmoraV4Launch`), predicted token and curve (`getAmmoraV4PredictedLaunchAtBlock`) and an `eth_call` preflight from your address. Your wallet signs the creation; the receipt is reconciled with `parseAmmoraV4LaunchCreatedReceipt`.
- **Trade on the launch curve (ALC)**: the connected `AmmoraV4LaunchCurveClient` reads live curve state and graduation progress, authenticates the curve against the factory (`tokenForCurve`) and fee policy, quotes buys/sells (`quoteExactInput`, `classifyAmmoraV4ExactInputFill`), plans the swap (`planSwapExactInput`) and exact approvals (`planERC20Approvals`), preflights it, re-quotes right before signing, and parses the result with `parseAmmoraV4SwapReceipt`.
- **Swap**: `AmmoraSwapClient.prepareExactIn` for a launch curve (`dbc`) or a graduated Ammora pool (`concentrated`, `compounding`, `almm`), executed through your wallet with `PreparedExactInputSwap.execute`.
- **Recent launches**: `LaunchCreated` events from the V4 factory with each curve's live status and progress.
- **Wrap / unwrap ETH ↔ WETH** (curves are quoted in WETH).

## Safety model

- No private keys, no backend. An injected wallet (MetaMask, OKX, any EIP-6963 wallet) signs every transaction, one button per step.
- Nothing is sent automatically: each state change (wrap, approve, launch, swap) is a separate wallet confirmation after a preflight.
- Testnet only. The Ammora SDK is beta and unaudited.

## Run locally

```sh
npm ci
npm run dev
```

`npm run build` outputs a static site in `dist/`. GitHub Actions deploys it to Pages on every push to `main`.

---
Ammora SDK on GIWA Sepolia · not affiliated with Ammora Labs.
