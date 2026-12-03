import "./style.css";
import {
  AmmoraSwapClient,
  AmmoraV4LaunchCurveClient,
  AMMORA_FEE_POLICY_VERSION,
  ammoraLaunchFactoryV4Abi,
  buildCreateAmmoraV4Launch,
  classifyAmmoraV4ExactInputFill,
  getAmmoraV4ConfigAtBlock,
  getAmmoraV4NextConfigId,
  getAmmoraV4PredictedLaunchAtBlock,
  giwaSepoliaAutoRoute,
  giwaSepoliaAutoRouteDeployment,
  giwaSepoliaAutoRoutePoolProfiles,
  parseAmmoraV4LaunchCreatedReceipt,
  parseAmmoraV4SwapReceipt,
  planERC20Approvals,
  resolveAmmoraFinalizedHead,
  verifyAmmoraV4CoreAtBlock,
  type AmmoraSwapModel,
  type AmmoraV4LaunchCurveState,
  type ERC20ApprovalRequirement,
} from "@ammora-protocol/sdk";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  isAddress,
  parseUnits,
  zeroAddress,
  type Address,
  type EIP1193Provider,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
} from "viem";

/* ------------------------------------------------------------------ */
/* Deployment: one explicit SDK generation (V4 auto-route) on GIWA     */
/* ------------------------------------------------------------------ */
const deployment = giwaSepoliaAutoRouteDeployment;
const L = deployment.contracts.launch;
if (deployment.chain.id !== 91342 || L.protocolVersion !== 4) throw new Error("GIWA Sepolia V4 deployment required");
const core = {
  configRegistry: L.configRegistry,
  launchFactory: L.factory,
  graduationAdapter: L.graduationAdapter,
  feePolicy: L.feePolicy,
};
const WETH = getAddress("0x4200000000000000000000000000000000000006");
const EXPLORER = deployment.chain.blockExplorerUrl ?? "https://sepolia-explorer.giwa.io";
const RPC = deployment.chain.rpcUrls[0]!;
const DEAD = getAddress("0x000000000000000000000000000000000000dEaD");

const chain = defineChain({
  id: deployment.chain.id,
  name: deployment.chain.name,
  nativeCurrency: deployment.chain.nativeCurrency,
  rpcUrls: { default: { http: [RPC] } },
  blockExplorers: { default: { name: "GIWA Explorer", url: EXPLORER } },
});

/** Serialize public RPC calls (pattern from the Ammora examples) so SDK Promise.all reads stay under rate limits. */
const pacedHttp = (url: string, intervalMs = 35): Transport => {
  let tail: Promise<unknown> = Promise.resolve();
  let nextStart = 0;
  return (parameters) => {
    const base = http(url, { retryCount: 1 })(parameters);
    return custom({
      request: (args) => {
        const result = tail.then(async () => {
          await new Promise((r) => setTimeout(r, Math.max(0, nextStart - Date.now())));
          try { return await base.request(args); } finally { nextStart = Date.now() + intervalMs; }
        });
        tail = result.catch(() => undefined);
        return result;
      },
    }, { retryCount: 0 })(parameters);
  };
};
const client = createPublicClient({ chain, transport: pacedHttp(RPC) }) as PublicClient;

const wethAbi = [
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
  { type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [{ name: "wad", type: "uint256" }], outputs: [] },
] as const;

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const val = (id: string) => ($<HTMLInputElement>(id).value ?? "").trim();
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const addrLink = (a: string) => `<a class="mono" href="${EXPLORER}/address/${a}" target="_blank" rel="noopener">${short(a)}</a>`;
const txLink = (h: string) => `<a class="mono" href="${EXPLORER}/tx/${h}" target="_blank" rel="noopener">${short(h)}</a>`;
const fmt = (v: bigint, d: number, max = 6) => {
  const s = formatUnits(v, d);
  const [i, f = ""] = s.split(".");
  const ff = f.slice(0, max).replace(/0+$/, "");
  return `${Number(i).toLocaleString("en-US")}${ff ? "." + ff : ""}`;
};
const errMsg = (e: unknown) => {
  const x = e as { shortMessage?: string; details?: string; message?: string };
  return x?.shortMessage ? `${x.shortMessage}${x.details ? ` (${x.details})` : ""}` : (x?.message ?? String(e)).split("\n")[0]!;
};
const table = (rows: [string, string][]) => `<table class="t">${rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("")}</table>`;
const box = (html: string, kind = "") => `<div class="box ${kind}">${html}</div>`;
const log = (m: string) => {
  const el = $("log");
  el.insertAdjacentHTML("afterbegin", `<div>${new Date().toLocaleTimeString()} · ${esc(m)}</div>`);
};
const parseAmount = (text: string, decimals: number) => {
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error("Enter a positive decimal amount");
  if ((text.split(".")[1]?.length ?? 0) > decimals) throw new Error(`At most ${decimals} decimal places`);
  const v = parseUnits(text, decimals);
  if (v <= 0n) throw new Error("Amount must be positive");
  return v;
};
const statusName = (s: number) => ["Uninitialized", "Active", "ReadyToMigrate", "Migrated"][s] ?? `Status ${s}`;

/* ------------------------------------------------------------------ */
/* Wallet (injected EIP-1193 / EIP-6963: MetaMask, OKX, …)             */
/* ------------------------------------------------------------------ */
type Announced = { info: { name: string; uuid: string; rdns?: string }; provider: EIP1193Provider };
const announced: Announced[] = [];
window.addEventListener("eip6963:announceProvider", (e: Event) => {
  const d = (e as CustomEvent<Announced>).detail;
  if (d && !announced.find((a) => a.info.uuid === d.info.uuid)) announced.push(d);
});
window.dispatchEvent(new Event("eip6963:requestProvider"));

let provider: EIP1193Provider | null = null;
let wallet: WalletClient | null = null;
let account: Address | null = null;

const pickProvider = (): EIP1193Provider | null => {
  const w = window as unknown as { ethereum?: EIP1193Provider; okxwallet?: EIP1193Provider };
  if (announced.length === 1) return announced[0]!.provider;
  if (announced.length > 1) {
    const names = announced.map((a, i) => `${i + 1}. ${a.info.name}`).join("\n");
    const pick = Number(prompt(`Choose a wallet:\n${names}`, "1"));
    return announced[(Number.isInteger(pick) && pick >= 1 && pick <= announced.length ? pick : 1) - 1]!.provider;
  }
  return w.ethereum ?? w.okxwallet ?? null;
};

async function ensureChain(p: EIP1193Provider) {
  const hex = `0x${chain.id.toString(16)}`;
  const current = (await p.request({ method: "eth_chainId" })) as string;
  if (parseInt(current, 16) === chain.id) return;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    const code = (e as { code?: number }).code;
    if (code === 4902 || code === -32603) {
      await p.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: hex, chainName: "GIWA Sepolia", nativeCurrency: chain.nativeCurrency, rpcUrls: [RPC], blockExplorerUrls: [EXPLORER] }],
      });
    } else throw e;
  }
}

async function connect() {
  const p = pickProvider();
  if (!p) { alert("No injected wallet found. Install MetaMask or OKX Wallet."); return; }
  const accs = (await p.request({ method: "eth_requestAccounts" })) as string[];
  if (!accs?.length) throw new Error("No account authorized");
  await ensureChain(p);
  provider = p;
  account = getAddress(accs[0]!);
  wallet = createWalletClient({ account, chain, transport: custom(p) });
  const btn = $("connect");
  btn.textContent = short(account);
  btn.classList.remove("primary");
  (p as unknown as { on?: (e: string, f: (x: unknown) => void) => void }).on?.("accountsChanged", (a) => {
    const list = a as string[];
    if (!list.length) { account = null; wallet = null; $("connect").textContent = "Connect wallet"; return; }
    account = getAddress(list[0]!);
    wallet = createWalletClient({ account, chain, transport: custom(p) });
    $("connect").textContent = short(account);
    void refreshBalances();
  });
  log(`Wallet connected ${account}`);
  await refreshBalances();
}

async function sendTx(tx: { to: Address; data: Hex; value?: bigint }, label: string): Promise<TransactionReceipt> {
  if (!wallet || !account || !provider) throw new Error("Connect a wallet first");
  await ensureChain(provider);
  log(`${label}: waiting for wallet signature`);
  const hash = await wallet.sendTransaction({ account, chain, to: tx.to, data: tx.data, value: tx.value ?? 0n });
  log(`${label}: submitted ${hash}`);
  const receipt = await client.waitForTransactionReceipt({ hash, pollingInterval: 1500, timeout: 180_000 });
  if (receipt.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  log(`${label}: confirmed in block ${receipt.blockNumber}`);
  return receipt;
}

async function balances(token?: Address) {
  if (!account) return null;
  const [eth, weth, tok] = await Promise.all([
    client.getBalance({ address: account }),
    client.readContract({ address: WETH, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
    token ? client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account] }) : Promise.resolve(0n),
  ]);
  return { eth, weth, tok };
}

async function refreshBalances() {
  const b = await balances();
  if (!b) return;
  $("w-bal").innerHTML = `ETH <strong>${fmt(b.eth, 18)}</strong> · WETH <strong>${fmt(b.weth, 18)}</strong>`;
}

/* ------------------------------------------------------------------ */
/* Step runner: every state change is its own button the user presses */
/* ------------------------------------------------------------------ */
type Step = { title: string; detail: string; done?: boolean; badge?: string; run?: () => Promise<void> };
function renderSteps(container: HTMLElement, steps: Step[], after: () => Promise<void>) {
  const wrap = document.createElement("div");
  wrap.className = "box";
  wrap.innerHTML = `<h3>Steps (your wallet signs each one)</h3>`;
  const list = document.createElement("div");
  list.className = "steps";
  steps.forEach((s) => {
    const el = document.createElement("div");
    el.className = `step${s.done ? " done" : ""}`;
    el.innerHTML = `<div><div class="s-t">${esc(s.title)}</div><div class="s-d">${s.detail}</div></div>`;
    if (s.done) el.insertAdjacentHTML("beforeend", `<span class="badge good">${esc(s.badge ?? "done")}</span>`);
    else if (s.run) {
      const b = document.createElement("button");
      b.className = "btn primary sm";
      b.textContent = account ? "Sign" : "Connect wallet";
      b.onclick = async () => {
        b.disabled = true;
        try {
          if (!account) await connect();
          else await s.run!();
          await after();
        } catch (e) {
          el.insertAdjacentHTML("beforeend", `<span class="badge bad">${esc(errMsg(e))}</span>`);
          b.disabled = false;
        }
      };
      el.appendChild(b);
    } else if (s.badge) el.insertAdjacentHTML("beforeend", `<span class="badge warn">${esc(s.badge)}</span>`);
    list.appendChild(el);
  });
  wrap.appendChild(list);
  container.appendChild(wrap);
}

async function approvalSteps(reqs: readonly ERC20ApprovalRequirement[], symbols: Record<string, string>): Promise<Step[]> {
  if (!account) {
    return reqs.map((r) => ({ title: `Approve ${symbols[r.token.toLowerCase()] ?? short(r.token)}`, detail: `Spender ${addrLink(r.spender)} · exact amount ${r.amount}`, run: async () => {} }));
  }
  const plans = await planERC20Approvals(client, account, reqs);
  return plans.map((p) => {
    const sym = symbols[p.requirement.token.toLowerCase()] ?? short(p.requirement.token);
    const detail = `Spender ${addrLink(p.requirement.spender)} · exact amount ${p.requirement.amount.toString()} raw · current allowance ${p.currentAllowance.toString()}`;
    if (!p.transactions.length) return { title: `Approve ${sym}`, detail, done: true, badge: "allowance OK" };
    return {
      title: `Approve ${sym}`,
      detail,
      run: async () => { for (const t of p.transactions) await sendTx({ to: t.to, data: t.data, value: t.value }, `Approve ${sym}`); },
    };
  });
}

async function simulate(tx: { to: Address; data: Hex; value?: bigint }): Promise<{ ok: boolean; msg: string; gas?: bigint }> {
  if (!account) return { ok: false, msg: "Connect a wallet to preflight from your address" };
  try {
    await client.call({ account, to: tx.to, data: tx.data, value: tx.value ?? 0n });
    let gas: bigint | undefined;
    try { gas = await client.estimateGas({ account, to: tx.to, data: tx.data, value: tx.value ?? 0n }); } catch { /* optional */ }
    return { ok: true, msg: "eth_call succeeds from your address at the latest block", gas };
  } catch (e) {
    return { ok: false, msg: errMsg(e) };
  }
}

/* ------------------------------------------------------------------ */
/* Live protocol status                                                */
/* ------------------------------------------------------------------ */
async function loadStatus() {
  const net = $("net");
  const el = $("status");
  try {
    const [chainId, head] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
    if (chainId !== 91342) throw new Error(`RPC returned chain ${chainId}`);
    const finalized = await resolveAmmoraFinalizedHead([client], giwaSepoliaAutoRoute.finality);
    await verifyAmmoraV4CoreAtBlock(client, core, finalized);
    const nextConfig = await getAmmoraV4NextConfigId(client, L.configRegistry, finalized);
    net.textContent = `GIWA Sepolia · ${chainId}`;
    net.className = "pill ok";
    el.innerHTML = [
      ["Chain", `GIWA Sepolia (${chainId})`],
      ["Latest block", `#${head.toLocaleString("en-US")}`],
      ["Confirmed snapshot", `#${finalized.toLocaleString("en-US")}`],
      ["V4 core bindings", `<span class="badge good">verified on-chain</span>`],
      ["Launch factory", addrLink(L.factory)],
      ["Config registry", addrLink(L.configRegistry)],
      ["Registered Configs", (nextConfig - 1n).toString()],
      ["SDK deployment", esc(deployment.slot)],
    ].map(([k, v]) => `<div class="kv"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("");
    log(`Live state read at block ${head}`);
  } catch (e) {
    net.textContent = "RPC unavailable";
    net.className = "pill bad";
    el.innerHTML = box(`Could not read GIWA Sepolia: ${esc(errMsg(e))}`, "bad");
  }
}

/* ------------------------------------------------------------------ */
/* Launch                                                              */
/* ------------------------------------------------------------------ */
let selectedConfig: Awaited<ReturnType<typeof getAmmoraV4ConfigAtBlock>> | null = null;

async function loadConfig() {
  const info = $("l-config-info");
  selectedConfig = null;
  try {
    const id = BigInt(val("l-config") || "0");
    if (id < 1n) throw new Error("Config IDs start at 1");
    const block = await client.getBlockNumber();
    const c = await getAmmoraV4ConfigAtBlock(client, L.configRegistry, id, block);
    selectedConfig = c;
    const cfg = c.config;
    info.className = "info";
    info.innerHTML = table([
      ["Config", `#${c.configId} ${c.enabled ? '<span class="badge good">enabled</span>' : '<span class="badge bad">disabled</span>'}`],
      ["Quote token", cfg.quoteToken.toLowerCase() === WETH.toLowerCase() ? `WETH ${addrLink(cfg.quoteToken)}` : addrLink(cfg.quoteToken)],
      ["Total supply", `${fmt(cfg.totalSupply, cfg.tokenDecimals, 0)} (${cfg.tokenDecimals} decimals)`],
      ["Graduates at", `${fmt(cfg.migrationQuoteThreshold, 18)} quote raised`],
      ["Starting fee", `${(cfg.cliffFeeBps / 100).toFixed(2)}%`],
      ["Creation fee", `${fmt(cfg.poolCreationFee, 18)} ETH`],
      ["Curve segments", String(c.segments.length)],
      ["Config owner", addrLink(c.identity.owner)],
    ]);
  } catch (e) {
    info.className = "info";
    info.innerHTML = box(`Config not readable: ${esc(errMsg(e))}`, "bad");
  }
}

function buildLaunchTx() {
  if (!selectedConfig) throw new Error("Load a Config first");
  if (!selectedConfig.enabled) throw new Error(`Config #${selectedConfig.configId} is disabled`);
  const name = val("l-name");
  const symbol = val("l-symbol").toUpperCase();
  if (!name || name.length > 32) throw new Error("Token name is required (max 32 chars)");
  if (!/^[A-Z0-9]{2,10}$/.test(symbol)) throw new Error("Symbol must be 2–10 letters/digits");
  const image = val("l-image");
  if (image && !/^(https:\/\/|ipfs:\/\/)/.test(image)) throw new Error("Image must be an https:// or ipfs:// URL");
  const meta: Record<string, string> = { name, symbol, description: val("l-desc"), launchpad: "Ammora Launchpad (kashyapjii)" };
  if (image) meta.image = image;
  const metadataURI = `data:application/json,${encodeURIComponent(JSON.stringify(meta))}`;
  const tx = buildCreateAmmoraV4Launch(
    { name, symbol, metadataURI, creatorMetadataURI: metadataURI, tokenDecimals: selectedConfig.config.tokenDecimals },
    selectedConfig.configId,
    selectedConfig.config.poolCreationFee,
  );
  return { name, symbol, metadataURI, tx };
}

async function previewLaunch() {
  const out = $("l-out");
  const send = $<HTMLButtonElement>("l-send");
  send.disabled = true;
  out.innerHTML = box("Preparing…");
  try {
    if (!selectedConfig) await loadConfig();
    const { name, symbol, metadataURI, tx } = buildLaunchTx();
    const block = await client.getBlockNumber();
    const rows: [string, string][] = [
      ["Token", `${esc(name)} (${esc(symbol)})`],
      ["Config", `#${selectedConfig!.configId}`],
      ["Target", `Launch factory ${addrLink(L.factory)}`],
      ["Value", `${fmt(tx.value, 18)} ETH creation fee`],
      ["Calldata", `<span class="mono">${tx.data.slice(0, 10)}… (${(tx.data.length - 2) / 2} bytes, built by <code>buildCreateAmmoraV4Launch</code>)</span>`],
      ["Metadata URI", `<span class="mono">${esc(metadataURI.slice(0, 120))}${metadataURI.length > 120 ? "…" : ""}</span>`],
      ["Approvals", "None needed to create a launch"],
    ];
    let ok = false;
    if (account) {
      const predicted = await getAmmoraV4PredictedLaunchAtBlock(client, L.factory, account, selectedConfig!.configId, metadataURI, block);
      rows.push(["Predicted token", addrLink(predicted.token)], ["Predicted curve", addrLink(predicted.curve)]);
      const bal = await client.getBalance({ address: account });
      const sim = await simulate({ to: L.factory, data: tx.data, value: tx.value });
      rows.push(["Your ETH", `${fmt(bal, 18)} ${bal > tx.value ? "" : '<span class="badge bad">insufficient</span>'}`]);
      rows.push(["Preflight", sim.ok ? `<span class="badge good">pass</span> ${esc(sim.msg)}${sim.gas ? ` · gas ≈ ${sim.gas.toLocaleString("en-US")}` : ""}` : `<span class="badge bad">fail</span> ${esc(sim.msg)}`]);
      ok = sim.ok;
    } else {
      rows.push(["Preflight", "Connect a wallet to predict addresses and simulate from your account"]);
    }
    out.innerHTML = box(`<h3>Launch plan (unsigned)</h3>${table(rows)}<div class="muted">Prediction is nonce-sensitive; the confirmed <code>LaunchCreated</code> receipt is the final identity.</div>`, ok ? "ok" : "");
    send.disabled = !ok;
  } catch (e) {
    out.innerHTML = box(esc(errMsg(e)), "bad");
  }
}

async function sendLaunch() {
  const out = $("l-out");
  const send = $<HTMLButtonElement>("l-send");
  send.disabled = true;
  try {
    const { name, symbol, tx } = buildLaunchTx();
    const sim = await simulate({ to: L.factory, data: tx.data, value: tx.value });
    if (!sim.ok) throw new Error(`Preflight failed just before signing: ${sim.msg}`);
    out.insertAdjacentHTML("beforeend", box("Confirm the launch in your wallet…"));
    const receipt = await sendTx({ to: L.factory, data: tx.data, value: tx.value }, `Launch ${symbol}`);
    const created = parseAmmoraV4LaunchCreatedReceipt(receipt, L.factory);
    if (created.configId !== selectedConfig!.configId || created.configHash !== selectedConfig!.configHash) throw new Error("Receipt did not reconcile with the selected Config");
    out.innerHTML = box(`<h3>🚀 ${esc(name)} launched</h3>${table([
      ["Transaction", txLink(receipt.transactionHash)],
      ["Block", `#${receipt.blockNumber}`],
      ["Token", addrLink(created.token)],
      ["Curve", addrLink(created.curve)],
      ["Config", `#${created.configId}`],
    ])}<div class="actions" style="margin-top:8px"><button class="btn primary sm" id="l-trade-new">Trade it on the curve</button></div>`, "ok");
    $("l-trade-new").onclick = () => { $<HTMLInputElement>("t-curve").value = created.curve; showTab("trade"); void loadCurve(); };
  } catch (e) {
    out.insertAdjacentHTML("beforeend", box(esc(errMsg(e)), "bad"));
    send.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* Trade on a launch curve                                             */
/* ------------------------------------------------------------------ */
let side: "buy" | "sell" = "buy";
let curveCtx: { curve: Address; sdk: AmmoraV4LaunchCurveClient; state: AmmoraV4LaunchCurveState; symbol: string; name: string; decimals: number } | null = null;

async function loadCurve() {
  const st = $("t-state");
  $("t-out").innerHTML = "";
  curveCtx = null;
  try {
    const raw = val("t-curve");
    if (!isAddress(raw, { strict: false })) throw new Error("Enter a curve address");
    const curve = getAddress(raw.toLowerCase());
    st.innerHTML = box("Reading curve…");
    const sdk = new AmmoraV4LaunchCurveClient(client, curve, core);
    const block = await client.getBlockNumber();
    const state = await sdk.getStateAtBlock(block);
    // Bind the curve to the reviewed factory and fee policy (as in the launch:quote example).
    const factoryToken = await client.readContract({ address: L.factory, abi: ammoraLaunchFactoryV4Abi, functionName: "tokenForCurve", args: [curve], blockNumber: block });
    if (factoryToken === zeroAddress || factoryToken.toLowerCase() !== state.baseToken.toLowerCase()
      || state.feePolicy.toLowerCase() !== L.feePolicy.toLowerCase() || state.feePolicyVersion !== AMMORA_FEE_POLICY_VERSION) {
      throw new Error("This curve is not bound to the reviewed Ammora V4 factory and fee policy");
    }
    const [symbol, name, decimals, progress] = await Promise.all([
      client.readContract({ address: state.baseToken, abi: erc20Abi, functionName: "symbol" }),
      client.readContract({ address: state.baseToken, abi: erc20Abi, functionName: "name" }),
      client.readContract({ address: state.baseToken, abi: erc20Abi, functionName: "decimals" }),
      sdk.getMigrationProgressAtBlock(block),
    ]);
    curveCtx = { curve, sdk, state, symbol, name, decimals: Number(decimals) };
    const b = await balances(state.baseToken);
    const pct = Math.min(100, progress.progressBps / 100);
    st.innerHTML = box(`<h3>${esc(name)} (${esc(symbol)}) <span class="badge ${state.status === 1 ? "good" : "warn"}">${statusName(state.status)}</span></h3>${table([
      ["Token", addrLink(state.baseToken)],
      ["Curve", addrLink(curve)],
      ["Quote reserve", `${fmt(state.quoteReserve, 18)} WETH`],
      ["Base reserve", `${fmt(state.baseReserve, Number(decimals), 2)} ${esc(symbol)}`],
      ["Current fee", `${(state.currentFeeBps / 100).toFixed(2)}%`],
      ["Graduation", `${fmt(progress.current, 18)} / ${fmt(progress.target, 18)} WETH (${pct.toFixed(1)}%)<div class="bar"><i style="width:${pct}%"></i></div>`],
      ["Creator", addrLink(state.creator)],
      ...(b ? [["Your balances", `${fmt(b.weth, 18)} WETH · ${fmt(b.tok, Number(decimals), 4)} ${esc(symbol)} · ${fmt(b.eth, 18)} ETH`] as [string, string]] : []),
      ...(state.canonicalPool !== zeroAddress ? [["Graduated pool", addrLink(state.canonicalPool)] as [string, string]] : []),
    ])}<div class="muted">Authenticated against factory <code>tokenForCurve</code> and fee policy at block #${block}.</div>`);
    $("t-unit").textContent = side === "buy" ? "WETH" : symbol;
  } catch (e) {
    st.innerHTML = box(esc(errMsg(e)), "bad");
  }
}

async function quoteTrade() {
  const out = $("t-out");
  out.innerHTML = box("Quoting…");
  try {
    if (!curveCtx || curveCtx.curve.toLowerCase() !== val("t-curve").toLowerCase()) await loadCurve();
    if (!curveCtx) throw new Error("Load a curve first");
    const { sdk, curve, symbol, decimals } = curveCtx;
    const state = await sdk.getState();
    if (state.status !== 1) throw new Error(`Curve is ${statusName(state.status)}; curve trading is closed${state.canonicalPool !== zeroAddress ? ". Use the Swap tab with the graduated pool." : ". Graduation needs the separate permissionless migrate() step."}`);
    const baseForQuote = side === "sell";
    const inDec = baseForQuote ? decimals : 18;
    const amountIn = parseAmount(val("t-amount"), inDec);
    const slippageBps = Number(val("t-slip"));
    if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 1000) throw new Error("Slippage must be 0–1000 bps");
    const raw = await sdk.quoteExactInput(amountIn, baseForQuote);
    const fill = classifyAmmoraV4ExactInputFill(raw, baseForQuote);
    if (fill.kind === "terminal-dust") throw new Error("Curve is at its terminal dust boundary; no trade is safe to submit.");
    if (fill.kind === "partial") throw new Error("This sell would only partially fill; reduce the amount.");
    const head = await client.getBlock();
    const plan = await sdk.planSwapExactInput({
      includedAmountIn: amountIn, baseForQuote, allowPartialFill: fill.allowPartialFill, slippageBps,
      recipient: account ?? DEAD, deadline: head.timestamp + 20n * 60n,
    });
    if (plan.quote.minimumAmountOut === 0n) throw new Error("Amount too small: the minimum output rounds to zero. Increase the amount.");
    const inSym = baseForQuote ? symbol : "WETH";
    const outSym = baseForQuote ? "WETH" : symbol;
    const outDec = baseForQuote ? 18 : decimals;
    out.innerHTML = box(`<h3>Quote · ${side === "buy" ? "Buy" : "Sell"} ${esc(symbol)}</h3>${table([
      ["You pay", `${fmt(plan.quote.amountIn, inDec)} ${esc(inSym)}`],
      ["Expected", `${fmt(plan.quote.amountOut, outDec)} ${esc(outSym)}`],
      ["Minimum (after slippage)", `${fmt(plan.quote.minimumAmountOut, outDec)} ${esc(outSym)}`],
      ["Curve fee", `${fmt(plan.quote.fee, inDec)} ${esc(inSym)}`],
      ["Fill", fill.kind === "graduation-boundary" ? `<span class="badge warn">graduation boundary</span> ${fmt(fill.refundableAmountIn, inDec)} returned` : `<span class="badge good">full</span>`],
      ["Quote block", `#${plan.quote.asOfBlock}`],
      ["Target", `${addrLink(plan.transaction.to)} <span class="mono">${plan.transaction.data.slice(0, 10)}</span>`],
      ["Deadline", new Date(Number(head.timestamp + 1200n) * 1000).toLocaleTimeString()],
    ])}`);

    const steps: Step[] = [];
    if (account && !baseForQuote) {
      const b = await balances();
      if (b && b.weth < amountIn) {
        const need = amountIn - b.weth;
        steps.push({
          title: `Wrap ${fmt(need, 18)} ETH → WETH`,
          detail: `You hold ${fmt(b.weth, 18)} WETH; buys on the curve pay in WETH. WETH <code>deposit()</code> on ${addrLink(WETH)}.`,
          ...(b.eth > need ? { run: async () => { await sendTx({ to: WETH, data: encodeFunctionData({ abi: wethAbi, functionName: "deposit" }), value: need }, "Wrap ETH"); } } : { badge: "not enough ETH (use the faucet)" }),
        });
      }
    }
    if (account && baseForQuote) {
      const b = await balances(curveCtx.state.baseToken);
      if (b && b.tok < amountIn) steps.push({ title: `Hold ${fmt(amountIn, decimals)} ${symbol}`, detail: `You hold ${fmt(b.tok, decimals)} ${esc(symbol)}.`, badge: "insufficient balance" });
    }
    const symbols = { [WETH.toLowerCase()]: "WETH", [curveCtx.state.baseToken.toLowerCase()]: symbol };
    const appr = await approvalSteps(plan.approvalRequirements, symbols);
    steps.push(...appr);
    const blocked = steps.some((s) => !s.done);
    const sim = blocked ? null : await simulate(plan.transaction);
    steps.push({
      title: "Preflight (simulate swap)",
      detail: sim ? `${sim.ok ? "Pass" : "Fail"}: ${esc(sim.msg)}${sim.gas ? ` · gas ≈ ${sim.gas.toLocaleString("en-US")}` : ""}` : "Runs once the steps above are complete.",
      done: !!sim?.ok, badge: sim?.ok ? "pass" : sim ? "fail" : "waiting",
    });
    if (sim?.ok) {
      steps.push({
        title: `Swap ${fmt(amountIn, inDec)} ${inSym} → ${outSym}`,
        detail: `Re-quotes right before signing; reverts if you would get less than the minimum.`,
        run: async () => {
          const h = await client.getBlock();
          const fresh = await sdk.planSwapExactInput({ includedAmountIn: amountIn, baseForQuote, allowPartialFill: fill.allowPartialFill, slippageBps, recipient: account!, deadline: h.timestamp + 20n * 60n });
          const receipt = await sendTx(fresh.transaction, `Swap on ${symbol} curve`);
          const parsed = parseAmmoraV4SwapReceipt(receipt, curve, { trader: account!, recipient: account!, baseForQuote, minimumAmountOut: fresh.quote.minimumAmountOut });
          out.insertAdjacentHTML("afterbegin", box(`<h3>Swap confirmed</h3>${table([
            ["Transaction", txLink(receipt.transactionHash)],
            ["Paid", `${fmt(parsed.consumedAmountIn, inDec)} ${esc(inSym)}`],
            ["Received", `${fmt(parsed.amountOut, outDec)} ${esc(outSym)}`],
            ["Fee", `${fmt(parsed.fee, inDec)} ${esc(inSym)}`],
          ])}`, "ok"));
        },
      });
    }
    renderSteps(out, steps, async () => { await refreshBalances(); const keep = out.querySelector(".box.ok")?.outerHTML ?? ""; await loadCurve(); await quoteTrade(); if (keep) out.insertAdjacentHTML("afterbegin", keep); });
  } catch (e) {
    out.innerHTML = box(esc(errMsg(e)), "bad");
  }
}

/* ------------------------------------------------------------------ */
/* Swap via AmmoraSwapClient                                           */
/* ------------------------------------------------------------------ */
let swapClient: AmmoraSwapClient | null = null;
async function prepareSwap() {
  const out = $("s-out");
  out.innerHTML = box("Preparing with AmmoraSwapClient…");
  try {
    swapClient ??= await AmmoraSwapClient.create(client, { deploymentCatalog: { [chain.id]: deployment }, factoryProfiles: giwaSepoliaAutoRoutePoolProfiles });
    const model = val("s-model") as AmmoraSwapModel;
    const poolRaw = val("s-pool");
    if (!isAddress(poolRaw, { strict: false })) throw new Error("Enter a pool or curve address");
    const pool = getAddress(poolRaw.toLowerCase());
    const tinRaw = val("s-tokenin") || WETH;
    if (!isAddress(tinRaw, { strict: false })) throw new Error("Token in must be an address");
    const tokenIn = getAddress(tinRaw.toLowerCase());
    const [dIn, sIn] = await Promise.all([
      client.readContract({ address: tokenIn, abi: erc20Abi, functionName: "decimals" }),
      client.readContract({ address: tokenIn, abi: erc20Abi, functionName: "symbol" }),
    ]);
    const amountIn = parseAmount(val("s-amount"), Number(dIn));
    const slippageBps = Number(val("s-slip"));
    const prepared = await swapClient.prepareExactIn({
      model, pool, tokenIn, inputAsset: "erc20", amountIn, payer: account ?? DEAD, recipient: account ?? DEAD, slippageBps, executionMode: "direct-wallet",
    });
    const q = prepared.quote;
    const [dOut, sOut] = await Promise.all([
      client.readContract({ address: q.tokenOut, abi: erc20Abi, functionName: "decimals" }),
      client.readContract({ address: q.tokenOut, abi: erc20Abi, functionName: "symbol" }),
    ]);
    out.innerHTML = box(`<h3>Prepared swap · ${esc(model)}</h3>${table([
      ["Pay", `${fmt(q.amountIn, Number(dIn))} ${esc(sIn)}`],
      ["Expected", `${fmt(q.expectedAmountOut, Number(dOut))} ${esc(sOut)}`],
      ["Minimum", `${fmt(q.minimumAmountOut, Number(dOut))} ${esc(sOut)}`],
      ["Fillable", `${fmt(q.fillableAmountIn, Number(dIn))} ${esc(sIn)}${q.remainderAmountIn > 0n ? ` (remainder ${fmt(q.remainderAmountIn, Number(dIn))})` : ""}`],
      ["Fee", q.feeAmount !== null ? `${fmt(q.feeAmount, Number(dIn))}` : "n/a"],
      ["Quote block", `#${q.quoteBlockNumber}`],
      ["Quote expires", new Date(q.expiresAtMs).toLocaleTimeString()],
      ["Target", `${addrLink(prepared.transaction.to)} <span class="mono">${prepared.transaction.data.slice(0, 10)}</span>`],
    ])}`);
    const steps: Step[] = [];
    if (account && tokenIn === WETH) {
      const b = await balances();
      if (b && b.weth < amountIn) {
        const need = amountIn - b.weth;
        steps.push({ title: `Wrap ${fmt(need, 18)} ETH → WETH`, detail: "Ammora pools custody WETH.", ...(b.eth > need ? { run: async () => { await sendTx({ to: WETH, data: encodeFunctionData({ abi: wethAbi, functionName: "deposit" }), value: need }, "Wrap ETH"); } } : { badge: "not enough ETH" }) });
      }
    }
    steps.push(...await approvalSteps(prepared.approvalRequirements, { [tokenIn.toLowerCase()]: sIn }));
    const blocked = steps.some((s) => !s.done);
    const sim = blocked ? null : await simulate(prepared.transaction);
    steps.push({ title: "Preflight (simulate swap)", detail: sim ? `${sim.ok ? "Pass" : "Fail"}: ${esc(sim.msg)}` : "Runs once the steps above are complete.", done: !!sim?.ok, badge: sim?.ok ? "pass" : sim ? "fail" : "waiting" });
    if (sim?.ok) {
      steps.push({
        title: `Swap ${fmt(amountIn, Number(dIn))} ${sIn} → ${sOut}`,
        detail: "Executed by the SDK's <code>PreparedExactInputSwap.execute</code> through your wallet: it refreshes the quote, simulates, and reconciles the receipt.",
        run: async () => {
          if (!wallet) throw new Error("Connect a wallet");
          const r = await prepared.execute(wallet, { onStatus: (s) => log(`swap: ${s.type}`) });
          out.insertAdjacentHTML("afterbegin", box(`<h3>Swap confirmed</h3>${table([
            ["Transaction", txLink(r.hash)],
            ["Received", r.amountReceived !== null ? `${fmt(r.amountReceived, Number(dOut))} ${esc(sOut)}` : "see explorer"],
          ])}`, "ok"));
        },
      });
    }
    renderSteps(out, steps, async () => { await refreshBalances(); const keep = out.querySelector(".box.ok")?.outerHTML ?? ""; await prepareSwap(); if (keep) out.insertAdjacentHTML("afterbegin", keep); });
  } catch (e) {
    out.innerHTML = box(esc(errMsg(e)), "bad");
  }
}

/* ------------------------------------------------------------------ */
/* Recent launches                                                     */
/* ------------------------------------------------------------------ */
const launchEvent = ammoraLaunchFactoryV4Abi.find((x) => x.type === "event" && x.name === "LaunchCreated")!;
const parseMeta = (uri: string): { name?: string; symbol?: string } => {
  try {
    if (!uri.startsWith("data:application/json,")) return {};
    const j = JSON.parse(decodeURIComponent(uri.slice("data:application/json,".length)));
    return { name: typeof j.name === "string" ? j.name : undefined, symbol: typeof j.symbol === "string" ? j.symbol : undefined };
  } catch { return {}; }
};

let exploreLoaded = false;
let exploreGen = 0;
async function loadExplore() {
  const gen = ++exploreGen;
  const list = $("e-list");
  list.innerHTML = `<div class="muted">Scanning LaunchCreated events…</div>`;
  try {
    const head = await client.getBlockNumber();
    type Log = { blockNumber: bigint; args: { token: Address; curve: Address; creator: Address; configId: bigint; metadataURI: string } };
    let logs: Log[] = [];
    const span = 9_000n;
    for (let i = 0n; i < 6n && logs.length < 12; i++) {
      const to = head - i * span;
      const from = to - span + 1n;
      const got = (await client.getLogs({ address: L.factory, event: launchEvent as never, fromBlock: from, toBlock: to })) as unknown as Log[];
      logs = [...got, ...logs];
    }
    const recent = logs.slice(-12).reverse();
    if (!recent.length) { list.innerHTML = `<div class="muted">No launches in the last ${(6n * span).toLocaleString("en-US")} blocks.</div>`; return; }
    list.innerHTML = "";
    for (const l of recent) {
      const meta = parseMeta(l.args.metadataURI);
      const row = document.createElement("div");
      row.className = "item";
      row.innerHTML = `<div><div class="nm">${esc(meta.name ?? "Token")} <span class="muted">${esc(meta.symbol ?? "")}</span></div><div class="muted mono">block #${l.blockNumber} · config ${l.args.configId}</div></div><div>${addrLink(l.args.curve)}</div><div class="muted">reading…</div>`;
      const b = document.createElement("button");
      b.className = "btn sm";
      b.textContent = "Trade";
      b.onclick = () => { $<HTMLInputElement>("t-curve").value = l.args.curve; showTab("trade"); void loadCurve(); };
      row.appendChild(b);
      list.appendChild(row);
      const cell = row.children[2] as HTMLElement;
      if (gen !== exploreGen) { cell.innerHTML = `<span class="muted">paused</span>`; continue; }
      try {
        const sdk = new AmmoraV4LaunchCurveClient(client, l.args.curve, core);
        const blk = await client.getBlockNumber();
        const [st, pr] = await Promise.all([sdk.getStateAtBlock(blk), sdk.getMigrationProgressAtBlock(blk)]);
        const pct = Math.min(100, pr.progressBps / 100);
        cell.innerHTML = `<span class="badge ${st.status === 1 ? "good" : "warn"}">${statusName(st.status)}</span> ${fmt(st.quoteReserve, 18, 4)} WETH raised · ${pct.toFixed(1)}%<div class="bar"><i style="width:${pct}%"></i></div>`;
      } catch (e) {
        cell.innerHTML = `<span class="badge bad">${esc(errMsg(e).slice(0, 60))}</span>`;
      }
    }
    exploreLoaded = true;
  } catch (e) {
    list.innerHTML = box(esc(errMsg(e)), "bad");
  }
}

/* ------------------------------------------------------------------ */
/* Wrap / unwrap                                                       */
/* ------------------------------------------------------------------ */
async function wrap(dir: "wrap" | "unwrap") {
  const out = $("w-out");
  try {
    if (!account) await connect();
    const amt = parseAmount(val("w-amount"), 18);
    const tx = dir === "wrap"
      ? { to: WETH, data: encodeFunctionData({ abi: wethAbi, functionName: "deposit" }), value: amt }
      : { to: WETH, data: encodeFunctionData({ abi: wethAbi, functionName: "withdraw", args: [amt] }) };
    const sim = await simulate(tx);
    if (!sim.ok) throw new Error(`Preflight failed: ${sim.msg}`);
    const r = await sendTx(tx, dir === "wrap" ? "Wrap ETH" : "Unwrap WETH");
    out.innerHTML = box(`${dir === "wrap" ? "Wrapped" : "Unwrapped"} ${fmt(amt, 18)} · ${txLink(r.transactionHash)}`, "ok");
    await refreshBalances();
  } catch (e) {
    out.innerHTML = box(esc(errMsg(e)), "bad");
  }
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */
function showTab(name: string) {
  if (name !== "explore") { exploreGen++; exploreLoaded = false; }
  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  document.querySelectorAll<HTMLElement>(".tabpane").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${name}`));
  if (name === "explore" && !exploreLoaded) void loadExplore();
}
document.querySelectorAll<HTMLButtonElement>(".tab").forEach((t) => (t.onclick = () => showTab(t.dataset.tab!)));
$("connect").onclick = () => connect().catch((e) => alert(errMsg(e)));
$("refresh-status").onclick = () => void loadStatus();
$("l-load-config").onclick = () => void loadConfig();
$("l-preview").onclick = () => void previewLaunch();
$("l-send").onclick = () => void sendLaunch();
$("t-load").onclick = () => void loadCurve();
$("t-quote").onclick = () => void quoteTrade();
$("t-buy").onclick = () => { side = "buy"; $("t-buy").classList.add("active"); $("t-sell").classList.remove("active"); $("t-unit").textContent = "WETH"; $("t-out").innerHTML = ""; };
$("t-sell").onclick = () => { side = "sell"; $("t-sell").classList.add("active"); $("t-buy").classList.remove("active"); $("t-unit").textContent = curveCtx?.symbol ?? "token"; $("t-out").innerHTML = ""; };
$("s-quote").onclick = () => void prepareSwap();
$("e-refresh").onclick = () => void loadExplore();
$("w-wrap").onclick = () => void wrap("wrap");
$("w-unwrap").onclick = () => void wrap("unwrap");

const params = new URLSearchParams(location.search);
const qCurve = params.get("curve");
if (qCurve && isAddress(qCurve, { strict: false })) { $<HTMLInputElement>("t-curve").value = qCurve; showTab("trade"); void loadCurve(); }

void (async () => { await loadStatus(); await loadConfig(); })();
setInterval(() => { if (!document.hidden) void loadStatus(); }, 30_000);
