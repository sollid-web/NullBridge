import "@fontsource-variable/familjen-grotesk";
import "./style.css";
import { getAddress, isAddress, JsonRpcProvider } from "ethers";
import type { ClientConfig } from "../../client/server.ts";
import type { Submission } from "../../client/submit.ts";
import {
  commitmentOf, createNote, decodeNote, encodeMemo, encodeNote, leafOf, payoutHashOf, TIERS, type Note, type Tier,
} from "../../shared/note.ts";
import { fetchLeaves, poolAt } from "../../shared/pool.ts";

const POLL_MS = 3_000;
const QUOTE_MS = 30_000;
const STORAGE_KEY = "nullbridge";

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`/api/${path}`, body && { method: "POST", body: JSON.stringify(body) });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.error);
  return answer;
}

const config = await api<ClientConfig>("config");
const provider = new JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true });
const pool = poolAt(config.pool, provider);
const relayerFee = (tier: number) => (BigInt(tier) * 10n ** 18n * BigInt(config.relayerFeeBps)) / 10_000n;
const received = (tier: number) => tier - (tier * config.relayerFeeBps) / 10_000;

// ------------------------------------------------------------------ state

/** Survives a page reload until the note is withdrawn. `memo` is missing for a note the user pasted in. */
interface Saved {
  note: string;
  memo?: string;
}
const loadSaved = (): Saved | null => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
const save = (saved: Saved) => localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));

let selectedTier: Tier = 100;
let leaves: bigint[] = [];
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

function copyButton(button: HTMLButtonElement, text: () => string) {
  button.onclick = async () => {
    await navigator.clipboard.writeText(text());
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = "Copy"), 1_500);
  };
}

// ------------------------------------------------------------------ the crowd (k-anonymity gauge)

async function refreshCrowd() {
  const tier = selectedTier;
  try {
    const [k, all] = await Promise.all([pool.deposits(tier).then(Number), fetchLeaves(pool)]);
    if (tier !== selectedTier) return;
    leaves = all;
    drawCrowd(tier, k);
    onPoolUpdate();
  } catch {
    document.querySelector("#gauge")!.textContent = "Can't reach BNB Chain. Retrying…";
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
    <p class="lead">Everyone uses the same three amounts, so the amount never gives you away.</p>
    <form novalidate>
      <fieldset><legend>Amount</legend><div class="tiers">
        ${TIERS.map((t) => `<label><input type="radio" name="tier" value="${t}" ${t === selectedTier ? "checked" : ""}>
          <strong>${t.toLocaleString("en-US")}</strong><span>USDT</span></label>`).join("")}
      </div></fieldset>
      <div class="field">
        <label class="above" for="refund">BNB Chain address for compensation</label>
        <input type="text" id="refund" placeholder="0x…" autocomplete="off" spellcheck="false" aria-describedby="refund-hint">
        <p class="hint" id="refund-hint">If the solver confirms your payment but never delivers, its bond pays you here.
          Don't use the wallet you plan to withdraw to: this address is public.</p>
      </div>
      <p class="status" role="status"></p>
      <button class="primary">Create payment</button>
    </form>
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
    const refundTo = $<HTMLInputElement>("#refund").value.trim();
    if (!isAddress(refundTo) || /^0x0+$/.test(refundTo)) {
      setStatus("Enter a BNB Chain address, starting with 0x.", true);
      return $("#refund").focus();
    }
    const note = createNote(selectedTier);
    const memo = encodeMemo({ tier: note.tier, commitment: commitmentOf(note), refundTo: getAddress(refundTo) });
    showPay(note, memo);
  };
  $("#load").onclick = () => {
    try {
      const note = decodeNote($<HTMLTextAreaElement>("#note").value);
      save({ note: encodeNote(note) });
      resume(note);
    } catch (error) {
      setStatus((error as Error).message, true);
    }
  };
}

// ------------------------------------------------------------------ step 2: save the note, then pay

function showPay(note: Note, memo: string) {
  const text = encodeNote(note);
  show(1, `
    <h2>Save your note first</h2>
    <p class="lead">This note is the only way to collect your ${note.tier} USDT. Anyone who has it can take the money.
      Nobody can recover it for you.</p>
    <div class="field"><label class="above" for="note">Your note</label>
      <textarea id="note" rows="3" readonly></textarea></div>
    <div class="row"><button class="primary" id="download">Download note</button></div>
    <p class="status" role="status"></p>`);
  $<HTMLTextAreaElement>("#note").value = text;
  $("#download").onclick = () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text + "\n"], { type: "text/plain" }));
    link.download = `nullbridge-note-${note.tier}-usdt.txt`;
    link.click();
    URL.revokeObjectURL(link.href);
    save({ note: text, memo });
    showPaymentDetails(note, memo);
  };
}

function showPaymentDetails(note: Note, memo: string) {
  let zatoshis = 0n;
  const zec = () => (Number(zatoshis) / 1e8).toFixed(4);
  show(1, `
    <h2>Send this payment from your Zcash wallet</h2>
    <p class="lead">Send it shielded, in one payment, with the memo exactly as shown. The memo is encrypted: only the solver can read it.</p>
    <dl class="pay">
      <div><dt>Amount</dt><dd class="amount" id="amount">Getting the price…</dd><button id="copy-amount">Copy</button></div>
      <div><dt>To</dt><dd id="to"></dd><button id="copy-to">Copy</button></div>
      <div><dt>Memo</dt><dd id="memo"></dd><button id="copy-memo">Copy</button></div>
    </dl>
    <div class="row">
      <a class="button" id="wallet">Open in Zcash wallet</a>
      ${config.simulator ? '<button class="primary" id="simulate" disabled>Simulate this payment (demo)</button>' : ""}
    </div>
    <p class="status" role="status">Waiting for your payment…</p>
    <p class="hint">The solver needs ${config.confirmations} Zcash confirmation${config.confirmations === 1 ? "" : "s"}.
      The amount follows the ZEC price and updates every 30 seconds. You can close this page and come back.</p>
    <div class="row" style="margin-top:1.5rem"><button id="cancel">Cancel this payment</button></div>`);
  $("#to").textContent = config.zcashAddress;
  $("#memo").textContent = memo;
  copyButton($("#copy-amount"), zec);
  copyButton($("#copy-to"), () => config.zcashAddress);
  copyButton($("#copy-memo"), () => memo);
  $("#cancel").onclick = () => {
    if (!confirm("Only cancel if you have not sent the ZEC. Your downloaded note still works if you have.")) return;
    localStorage.removeItem(STORAGE_KEY);
    clearInterval(timer);
    showChoose();
  };

  const updateQuote = async () => {
    try {
      zatoshis = BigInt((await api<Record<string, string>>("quote"))[note.tier]);
      $("#amount").textContent = `${zec()} ZEC`;
      const memo64 = btoa(memo).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
      $<HTMLAnchorElement>("#wallet").href = `zcash:${config.zcashAddress}?amount=${zec()}&memo=${memo64}`;
      const simulate = flow.querySelector<HTMLButtonElement>("#simulate");
      if (simulate && !simulate.dataset.used) simulate.disabled = false;
    } catch (error) {
      $("#amount").textContent = "Price unavailable. Don't pay yet.";
      setStatus((error as Error).message, true);
    }
  };
  void updateQuote();
  const timer = setInterval(updateQuote, QUOTE_MS);

  const simulate = flow.querySelector<HTMLButtonElement>("#simulate");
  if (simulate) simulate.onclick = async () => {
    simulate.dataset.used = "yes";
    simulate.disabled = true;
    setStatus("Simulated payment sent. The solver is funding your note…");
    try {
      await api("simulate-payment", { zatoshis: `${zatoshis}`, memo });
    } catch (error) {
      setStatus((error as Error).message, true);
    }
  };
  onPoolUpdate = () => {
    if (!isFunded(note)) return;
    clearInterval(timer);
    showWithdraw(note);
  };
  onPoolUpdate();
}

// ------------------------------------------------------------------ step 3: withdraw

const isFunded = (note: Note) => leaves.includes(leafOf(commitmentOf(note), note.tier));

function showWaiting(note: Note) {
  show(1, `<h2>This note has no money yet</h2>
    <p class="lead">It will open here as soon as the solver has funded it with ${note.tier} USDT.</p>
    <div class="row"><button id="back">Use a different note</button></div>`);
  $("#back").onclick = () => { localStorage.removeItem(STORAGE_KEY); showChoose(); };
  onPoolUpdate = () => { if (isFunded(note)) showWithdraw(note); };
}

function showWithdraw(note: Note) {
  const amount = received(note.tier);
  show(2, `
    <h2>Your ${note.tier} USDT is in the pool</h2>
    <p class="lead">Withdraw now, or come back later with your note. The longer you wait, the bigger the crowd you leave with.</p>
    <form novalidate>
      <div class="field"><label class="above" for="recipient">Send to this BNB Chain wallet</label>
        <input type="text" id="recipient" placeholder="0x…" autocomplete="off" spellcheck="false" aria-describedby="recipient-hint">
        <p class="hint" id="recipient-hint">Use a new, empty wallet. It needs no BNB: a relayer pays the gas and keeps ${note.tier - amount} USDT.</p></div>
      <label class="check"><input type="checkbox" id="direct" checked>
        <span>If ${config.routeName} doesn't answer, send directly. The relayer would then see your IP address.</span></label>
      <button class="primary">Withdraw ${amount} USDT</button>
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
        payoutHash: payoutHashOf(chainId, config.pool, getAddress(recipient), config.relayer, fee),
      });
      setStatus(`Sending through ${config.routeName}…`);
      const result = await api<Submission>("withdraw", {
        allowDirect: $<HTMLInputElement>("#direct").checked,
        payload: {
          proof: proof.proof, root: `${proof.root}`, nullifierHash: `${proof.nullifierHash}`, tier: note.tier,
          recipient: getAddress(recipient), relayer: config.relayer, fee: `${fee}`,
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
    <h2>${amount} USDT sent</h2>
    <p class="lead">It is in ${recipient}. The proof shows it came from one of the ${note.tier} USDT deposits, but not which one.</p>
    <dl class="pay">
      <div><dt>Route</dt><dd id="route"></dd></div>
      <div><dt>Transaction</dt><dd id="tx"></dd></div>
    </dl>
    <button class="primary">Start another transfer</button>`);
  $("#route").textContent = result.route === "socks5"
    ? `Sent through ${config.routeName}`
    : `Sent directly because ${config.routeName} failed (${result.fallbackReason}). The relayer saw your IP address.`;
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

function resume(note: Note, memo?: string) {
  selectedTier = note.tier;
  if (isFunded(note)) showWithdraw(note);
  else if (memo) showPaymentDetails(note, memo);
  else showWaiting(note);
}

const saved = loadSaved();
if (saved) selectedTier = decodeNote(saved.note).tier;
await refreshCrowd();
if (saved) resume(decodeNote(saved.note), saved.memo);
else showChoose();
setInterval(refreshCrowd, POLL_MS);
