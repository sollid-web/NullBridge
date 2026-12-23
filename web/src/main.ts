import "@fontsource-variable/familjen-grotesk";
import "./style.css";
import { formatEther, getAddress, isAddress, JsonRpcProvider } from "ethers";
import type { ClientConfig } from "../../client/server.ts";
import type { Route, Submission } from "../../client/submit.ts";
import {
  claimHashOf, commitmentOf, createNote, decodeNote, encodeMemo, encodeNote, leafOf, payoutHashOf, TIERS, type Note, type Tier,
} from "../../shared/note.ts";
import { fetchLeaves, findOrder, GAS_STIPEND, OrderStatus, poolAt } from "../../shared/pool.ts";
import { payWithNoirWallet } from "./noir-wallet.ts";

const POLL_MS = 3_000;
const STORAGE_KEY = "nullbridge";

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`/api/${path}`, body && { method: "POST", body: JSON.stringify(body) });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.error);
  return answer;
}

const config = await api<ClientConfig>("config");
const rpcUrl = new URL(config.rpcUrl, location.href).href; // strict mode: this app, which uses the proxy
const provider = new JsonRpcProvider(rpcUrl, config.chainId, { staticNetwork: true });
const pool = poolAt(config.pool, provider);
const relayerFee = (tier: number) => (BigInt(tier) * 10n ** 18n * BigInt(config.relayerFeeBps)) / 10_000n;
const stipend = formatEther(GAS_STIPEND);
const received = (tier: number) => tier - (tier * config.relayerFeeBps) / 10_000;

// ------------------------------------------------------------------ state

/** Survives a page reload until the note is withdrawn. */
interface Saved {
  note: string;
  paid?: boolean; // so a reload never invites the user to pay twice
}
const loadSaved = (): Saved | null => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
const save = (saved: Saved) => localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));

let selectedTier: Tier = 100;
let allowDirect = true;
let leaves: bigint[] = [];
let online = false; // whether the pool has been read at least once
let onPoolUpdate = () => {};

// ------------------------------------------------------------------ small DOM helpers

const flow = document.querySelector<HTMLElement>("#flow")!;
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => flow.querySelector<T>(selector)!;
const STEPS = ["Choose amount", "Pay in ZEC", "Withdraw USDT"];

function show(step: number, html: string) {
  onPoolUpdate = () => {};
  const steps = STEPS.map((s, i) => `<li ${i === step ? 'aria-current="step"' : ""}>${i + 1}. ${s}</li>`).join("");
  flow.innerHTML = `<ol class="steps">${steps}</ol>${html}`;
  const heading = $("h2");
  heading.tabIndex = -1;
  heading.focus();
}

function setStatus(text: string, isError = false) {
  const status = $(".status");
  status.textContent = text;
  status.classList.toggle("error", isError);
}

function copyButton(button: HTMLButtonElement, text: string) {
  button.onclick = async () => {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = "Copy"), 1_500);
  };
}

const directChoice = (who: string) => config.requireMixnet ? `<p class="strict">Strict mode: ${config.routeName} only.
  If it doesn't answer, this stops and nothing is sent.</p>` : `<label class="check"><input type="checkbox" id="direct" ${allowDirect ? "checked" : ""}>
  <span>If ${config.routeName} doesn't answer, connect directly. ${who} would then see your IP address.</span></label>`;
const readDirectChoice = () => (allowDirect = !config.requireMixnet && $<HTMLInputElement>("#direct").checked);

const routeText = ({ route, fallbackReason }: Route, who: string) => route === "socks5"
  ? `Sent through ${config.routeName}`
  : `Sent directly because ${config.routeName} failed (${fallbackReason}). ${who} saw your IP address.`;

// ------------------------------------------------------------------ the crowd (k-anonymity gauge)

async function refreshCrowd() {
  const tier = selectedTier;
  try {
    const [k, all] = await Promise.all([pool.deposits(tier).then(Number), fetchLeaves(pool)]);
    if (tier !== selectedTier) return;
    leaves = all;
    online = true;
    drawCrowd(tier, k);
    onPoolUpdate();
  } catch {
    document.querySelector("#gauge")!.textContent = `Can't reach BNB Chain${config.requireMixnet ? ` through ${config.routeName}. Nothing is sent directly` : ""}. Retrying…`;
  }
}

let drawn = { tier: 0, k: 0 };
function drawCrowd(tier: number, k: number) {
  const marks = document.querySelector("#marks")!;
  const sameTier = drawn.tier === tier;
  const visible = Math.min(k, 240);
  marks.innerHTML = Array.from({ length: visible }, (_, i) =>
    `<span class="mark${sameTier && i >= drawn.k ? " new" : ""}"></span>`).join("");
  const strength = k < 5 ? "That is a small crowd. Waiting for more deposits makes you harder to trace."
    : k < 20 ? "That is a fair crowd. More deposits make you harder to trace."
    : "That is a strong crowd.";
  document.querySelector("#gauge")!.innerHTML = k === 0
    ? `Nobody has deposited ${tier} USDT yet. The first withdrawal would stand out.`
    : `A ${tier} USDT withdrawal could belong to any of <b>${k}</b> deposit${k === 1 ? "" : "s"}. ${strength}`;
  drawn = { tier, k };
}

// ------------------------------------------------------------------ step 1: choose

function showChoose() {
  show(0, `
    <h2>How much do you want to move?</h2>
    <p class="lead">Everyone uses the same two amounts, so the amount never gives you away.</p>
    <form novalidate>
      <fieldset><legend>Amount</legend><div class="tiers">
        ${TIERS.map((t) => `<label><input type="radio" name="tier" value="${t}" ${t === selectedTier ? "checked" : ""}>
          <strong>${t.toLocaleString("en-US")}</strong><span>USDT</span></label>`).join("")}
      </div></fieldset>
      <button class="primary">Create payment</button>
    </form>
    <p class="status" role="status"></p>
    <details><summary>I already have a note</summary>
      <div class="field"><label class="above" for="note">Your note</label>
        <textarea id="note" rows="3" spellcheck="false" placeholder="nullbridge-…"></textarea></div>
      <button id="load">Open note</button>
    </details>`);

  flow.querySelectorAll<HTMLInputElement>("[name=tier]").forEach((radio) => {
    radio.onchange = () => { selectedTier = Number(radio.value) as Tier; void refreshCrowd(); };
  });
  $("form").onsubmit = (event) => {
    event.preventDefault();
    showNote(createNote(selectedTier));
  };
  $("#load").onclick = () => {
    try {
      const note = decodeNote($<HTMLTextAreaElement>("#note").value);
      save({ note: encodeNote(note) });
      void resume(note);
    } catch (error) {
      setStatus((error as Error).message, true);
    }
  };
}

// ------------------------------------------------------------------ step 2: save the note, reserve, pay

function showNote(note: Note) {
  const text = encodeNote(note);
  show(1, `
    <h2>Save your note first</h2>
    <p class="lead">This note is the only way to collect your ${note.tier} USDT. Anyone who has it can take the money.
      Nobody can recover it for you.</p>
    <div class="field"><label class="above" for="note">Your note</label>
      <textarea id="note" rows="3" readonly></textarea></div>
    ${directChoice("The solver")}
    <div class="row"><button class="primary" id="download">Download note and reserve ${note.tier} USDT</button></div>
    <p class="status" role="status"></p>
    <p class="hint">Before you pay, the solver has to lock ${(note.tier * 11) / 10} USDT for you on BNB Chain.</p>`);
  $<HTMLTextAreaElement>("#note").value = text;
  const button = $<HTMLButtonElement>("#download");
  button.onclick = async () => {
    if (!button.dataset.saved) {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([text + "\n"], { type: "text/plain" }));
      link.download = `nullbridge-note-${note.tier}-usdt.txt`;
      link.click();
      URL.revokeObjectURL(link.href);
      button.dataset.saved = "yes";
    }
    readDirectChoice();
    button.disabled = true;
    setStatus(`Asking the solver through ${config.routeName}…`);
    try {
      const { order, route } = await reserve(note);
      save({ note: text });
      showPaymentDetails(note, order, route);
    } catch (error) {
      setStatus(`${(error as Error).message} You have not paid anything.`, true);
      button.textContent = "Try again";
      button.disabled = false;
    }
  };
}

type Order = NonNullable<Awaited<ReturnType<typeof readOrder>>>;

async function readOrder(note: Note) {
  const [order, reserveWindow] = await Promise.all([
    findOrder(pool, config.solver, commitmentOf(note)), pool.reserveWindow().then(Number)]);
  // Someone else's reservation for this note could not be claimed by its owner.
  if (!order || order.claimHash !== claimHashOf(note) || order.tier !== note.tier) return null;
  // Leaves half of the reservation for Zcash confirmations and, if needed, a claim.
  return { ...order, payBy: order.deadline - reserveWindow / 2 };
}

/** Trusts nothing the solver says: the bond must be locked on-chain, at a fair price, before the user pays. */
async function reserve(note: Note) {
  const quote = BigInt((await api<Record<string, string>>("quote"))[note.tier]);
  const route = await api<Route>("reserve", {
    allowDirect, payload: { commitment: `${commitmentOf(note)}`, tier: note.tier, claimHash: claimHashOf(note) },
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    const order = await readOrder(note);
    if (order?.status === OrderStatus.Reserved) {
      if (order.zatoshis * 100n > quote * 102n) throw new Error("The solver asks for more ZEC than the market price.");
      return { order, route };
    }
    await new Promise((r) => setTimeout(r, 1_000)); // another node may be a block behind
  }
  throw new Error("The solver has not locked its bond.");
}

const isLate = (order: Order) => Date.now() / 1000 > order.payBy;
const clock = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const recovery = () => `<details><summary>I paid, but nothing happened</summary>
  <p>Tell the pool that you paid. If the solver doesn't answer in time, its bond funds your note, and the pool learns no address of yours.
    Any wallet with a little BNB can send this. Don't use one that people know is yours.</p>
  <code>RPC_URL=${rpcUrl} POOL=${config.pool} SOLVER=${config.solver} PRIVATE_KEY=0x… npm run recover -- "your note"</code>
</details>`;

function showPaymentDetails(note: Note, order: Order, route?: Route) {
  const memo = encodeMemo(commitmentOf(note));
  const zec = (Number(order.zatoshis) / 1e8).toFixed(4); // quotes are whole multiples of 0.0001 ZEC
  const memo64 = btoa(memo).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const waiting = `Waiting for ${config.confirmations} Zcash confirmation${config.confirmations === 1 ? "" : "s"}…`;
  show(1, `
    <h2>Pay before ${clock(order.payBy)}</h2>
    <p class="lead">The solver has locked ${(note.tier * 11) / 10} USDT for you on BNB Chain. Send this shielded, in one payment,
      with the memo exactly as shown. Only the solver can read the memo.</p>
    <dl class="pay">
      <div><dt>Amount</dt><dd class="amount">${zec} ZEC</dd><button id="copy-amount">Copy</button></div>
      <div><dt>To</dt><dd id="to"></dd><button id="copy-to">Copy</button></div>
      <div><dt>Memo</dt><dd id="memo"></dd><button id="copy-memo">Copy</button></div>
    </dl>
    <div class="row" id="ways">
      ${config.simulator ? '<button class="primary" id="simulate">Simulate this payment (demo)</button>' : ""}
      <button ${config.simulator ? "" : 'class="primary"'} id="noir">Pay with NoirWallet</button>
      <a class="button" id="wallet">Open another Zcash wallet</a>
    </div>
    <p class="status" role="status"></p>
    <p class="hint" id="route"></p>
    <p class="hint">You can close this page and come back.</p>
    ${recovery()}`);
  $("#to").textContent = config.zcashAddress;
  $("#memo").textContent = memo;
  $<HTMLAnchorElement>("#wallet").href = `zcash:${config.zcashAddress}?amount=${zec}&memo=${memo64}`;
  if (route) $("#route").textContent = `Reservation request: ${routeText(route, "The solver")}`;
  copyButton($("#copy-amount"), zec);
  copyButton($("#copy-to"), config.zcashAddress);
  copyButton($("#copy-memo"), memo);

  const ways = flow.querySelectorAll<HTMLButtonElement>("#ways button");
  let sending = false;
  const paid = () => {
    save({ note: encodeNote(note), paid: true });
    $("#ways").hidden = true;
    setStatus(waiting);
  };
  const payBy = (send: () => Promise<unknown>, message: string) => async () => {
    sending = true;
    ways.forEach((button) => (button.disabled = true));
    setStatus(message);
    try {
      await send();
      paid();
    } catch (error) {
      setStatus((error as Error).message, true);
      ways.forEach((button) => (button.disabled = false));
    }
    sending = false;
  };
  $("#noir").onclick = payBy(() => payWithNoirWallet(config.zcashAddress, zec, memo), "Approve the payment in NoirWallet…");
  const simulate = flow.querySelector<HTMLButtonElement>("#simulate");
  if (simulate) simulate.onclick = payBy(
    () => api("simulate-payment", { zatoshis: `${order.zatoshis}`, memo }), "Sending a simulated payment…");
  if (loadSaved()?.paid) paid();

  onPoolUpdate = () => {
    if (isFunded(note)) showWithdraw(note);
    else if (isLate(order) && !sending && !loadSaved()?.paid) showWaiting(note, order);
  };
  onPoolUpdate();
}

/** A note without money that must not be paid for now. */
function showWaiting(note: Note, order: Order | null) {
  const why = !order ? "No solver has reserved it. Don't pay for it."
    : order.status === OrderStatus.Claimed ? `The pool knows that you say you paid. The solver has until ${clock(order.deadline)} to answer.`
    : order.status === OrderStatus.Denied ? "The solver says it was not paid. The contract cannot check that. Keep your Zcash transaction id."
    : "The time to pay for it is over. Don't pay now. If you already did, it will open here when the solver funds it.";
  show(1, `<h2>This note has no money yet</h2>
    <p class="lead">${why}</p>
    <div class="row"><button class="primary" id="back">Start a new transfer</button></div>
    ${order ? recovery() : ""}`);
  $("#back").onclick = () => { localStorage.removeItem(STORAGE_KEY); showChoose(); };
  onPoolUpdate = () => { if (isFunded(note)) showWithdraw(note); };
}

// ------------------------------------------------------------------ step 3: withdraw

const isFunded = (note: Note) => leaves.includes(leafOf(commitmentOf(note), note.tier));

function showWithdraw(note: Note) {
  const amount = received(note.tier);
  show(2, `
    <h2>Your ${note.tier} USDT is in the pool</h2>
    <p class="lead">Withdraw now, or come back later with your note. The longer you wait, the bigger the crowd you leave with.</p>
    <form novalidate>
      <div class="field"><label class="above" for="recipient">Send to this BNB Chain wallet</label>
        <input type="text" id="recipient" placeholder="0x…" autocomplete="off" spellcheck="false" aria-describedby="recipient-hint">
        <p class="hint" id="recipient-hint">Use a new, empty wallet. A relayer pays the gas and sends ${stipend} BNB along, so you can use
          the money at once. It keeps ${note.tier - amount} USDT.</p></div>
      ${directChoice("The relayer")}
      <button class="primary">Withdraw ${amount} USDT + ${stipend} BNB</button>
      <p class="status" role="status" style="margin-top:1rem"></p>
    </form>`);
  $("form").onsubmit = async (event) => {
    event.preventDefault();
    const recipient = $<HTMLInputElement>("#recipient").value.trim();
    if (!isAddress(recipient) || /^0x0+$/.test(recipient)) {
      setStatus("Enter a BNB Chain address, starting with 0x.", true);
      return $("#recipient").focus();
    }
    const button = $<HTMLButtonElement>("button.primary");
    button.disabled = true;
    try {
      setStatus("Creating the proof on this device…");
      const [{ proveWithdrawal }, circuit] = await Promise.all([
        import("../../shared/prove.ts"), import("../../shared/circuit.json")]);
      const chainId = BigInt(config.chainId);
      const fee = relayerFee(note.tier);
      const proof = await proveWithdrawal(circuit.default as never, {
        note, chainId, leaves: await fetchLeaves(pool),
        payoutHash: payoutHashOf(chainId, config.pool, getAddress(recipient), config.relayer, fee, GAS_STIPEND),
      });
      setStatus(`Sending through ${config.routeName}…`);
      const result = await api<Submission>("withdraw", {
        allowDirect: readDirectChoice(),
        payload: {
          proof: proof.proof, root: `${proof.root}`, nullifierHash: `${proof.nullifierHash}`, tier: note.tier,
          recipient: getAddress(recipient), relayer: config.relayer, fee: `${fee}`, gasStipend: `${GAS_STIPEND}`,
        },
      });
      localStorage.removeItem(STORAGE_KEY);
      showDone(note, amount, getAddress(recipient), result);
    } catch (error) {
      setStatus((error as Error).message, true);
      button.disabled = false;
    }
  };
}

function showDone(note: Note, amount: number, recipient: string, result: Submission) {
  show(2, `
    <h2>${amount} USDT and ${stipend} BNB sent</h2>
    <p class="lead">It is in ${recipient}. The proof shows it came from one of the ${note.tier} USDT deposits, but not which one.
      The BNB pays for your next transactions, so no other wallet has to fund this one.</p>
    <dl class="pay">
      <div><dt>Route</dt><dd id="route"></dd></div>
      <div><dt>Transaction</dt><dd id="tx"></dd></div>
    </dl>
    <button class="primary">Start another transfer</button>`);
  $("#route").textContent = routeText(result, "The relayer");
  if (config.explorerUrl) {
    $("#tx").innerHTML = `<a href="${config.explorerUrl}/tx/${result.txHash}" target="_blank" rel="noopener">${result.txHash}</a>`;
  } else $("#tx").textContent = result.txHash;
  $("button").onclick = showChoose;
}

// ------------------------------------------------------------------ start

const disclosure = config.simulator
  ? "Local demo. The contracts, the proof and the relayer are real. The money, the ZEC payment and the starting deposits are not."
  : config.chainId === 97 ? "Runs on BNB testnet and Zcash testnet. Test money only." : "";
const priceNote = config.fixedPrice ? " The ZEC price is fixed for the demo." : "";
document.querySelector("#disclosure")!.textContent = disclosure + priceNote;

async function resume(note: Note) {
  try {
    await open(note);
  } catch {
    showUnreachable(note);
  }
}

function showUnreachable(note: Note) {
  show(1, `<h2>Can't check your note right now</h2>
    <p class="lead">BNB Chain doesn't answer. Your note is safe. This page tries again by itself.</p>`);
  onPoolUpdate = () => void resume(note);
}

async function open(note: Note) {
  selectedTier = note.tier;
  if (isFunded(note)) return showWithdraw(note);
  const order = await readOrder(note);
  if (order?.status === OrderStatus.Reserved && (loadSaved()?.paid || !isLate(order))) showPaymentDetails(note, order);
  else showWaiting(note, order);
}

const saved = loadSaved();
if (saved) selectedTier = decodeNote(saved.note).tier;
await refreshCrowd();
if (saved && !online) showUnreachable(decodeNote(saved.note));
else if (saved) await resume(decodeNote(saved.note));
else showChoose();
for (;;) { // one at a time: a mixnet can take longer than the pause
  await new Promise((r) => setTimeout(r, POLL_MS));
  await refreshCrowd();
}
