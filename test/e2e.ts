// Drives the full demo in a real browser: npm run test:e2e
// Set SOCKS_URL=socks5h://127.0.0.1:1 to exercise the direct fallback.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Contract, JsonRpcProvider, Wallet } from "ethers";

const { chromium } = createRequire(import.meta.url)("playwright");
const ROOT = join(import.meta.dirname, "..");
const SHOTS = process.env.SHOTS ?? join(ROOT, ".demo/screenshots");
const expectFallback = Boolean(process.env.SOCKS_URL);
mkdirSync(SHOTS, { recursive: true });

const demo = spawn(process.execPath, [join(ROOT, "scripts/demo.ts")], { stdio: ["ignore", "pipe", "inherit"] });
let log = "";
await new Promise<void>((resolve, reject) => {
  demo.stdout.on("data", (chunk) => {
    log += chunk;
    if (log.includes("[client] open") && log.includes("relayer 0x")) resolve();
  });
  demo.on("exit", () => reject(new Error(`demo stopped:\n${log}`)));
});
process.once("SIGTERM", () => { demo.kill(); process.exit(1); });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(8_000);
  const problems: string[] = [];
  page.on("pageerror", (e: Error) => problems.push(e.message));
  page.on("console", (m: { type(): string; text(): string }) => m.type() === "error" && problems.push(m.text()));
  const shot = (name: string) => page.screenshot({ path: join(SHOTS, `${name}.png`) });
  const step = (text: string) => console.log(`ok - ${text}`);
  const started = performance.now();

  await page.goto("http://localhost:4173");
  await page.getByText("23", { exact: true }).waitFor();
  await shot("1-choose");
  await page.getByText("USDT", { exact: true }).nth(1).click();
  await page.getByText("12", { exact: true }).waitFor();
  step("gauge follows the selected amount: 23 deposits at 100, 12 at 500");

  await page.getByRole("button", { name: "Create payment" }).click();
  await page.getByText("Enter a BNB Chain address").waitFor();
  await page.getByLabel("BNB Chain address for compensation").fill("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
  await page.getByRole("button", { name: "Create payment" }).click();
  await shot("2-note");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download note" }).click()]);
  const note = readFileSync(await download.path(), "utf8").trim();
  await page.getByText(/^\d+\.\d{4} ZEC$/).waitFor();
  await shot("3-pay");
  step("payment details appear only after the note is saved, with a live ZEC price");

  await page.reload();
  await page.getByText(/^\d+\.\d{4} ZEC$/).waitFor();
  step("a page reload keeps the payment");

  await page.getByRole("button", { name: /Simulate/ }).click();
  await page.getByText("Your 500 USDT is in the pool").waitFor({ timeout: 20_000 });
  await page.getByText("13", { exact: true }).waitFor();
  await shot("4-withdraw");
  step("the solver funded the note and the crowd grew from 12 to 13");

  const recipient = Wallet.createRandom().address;
  await page.getByLabel("Send to this BNB Chain wallet").fill(recipient);
  await page.getByRole("button", { name: "Withdraw 495 USDT" }).click();
  const proving = performance.now();
  await page.getByText(/^Sending through|^495 USDT sent$/).first().waitFor({ timeout: 40_000 });
  console.log(`   proof took ${((performance.now() - proving) / 1000).toFixed(1)} s in the browser`);
  await page.getByText("495 USDT sent").waitFor({ timeout: 30_000 });
  await shot("5-done");
  const route = await page.locator("#route").innerText();
  assert.match(route, expectFallback ? /^Sent directly.*ECONNREFUSED/ : /^Sent through the local test proxy$/);
  const seconds = Math.round((performance.now() - started) / 1000);
  step(`browser proof verified on-chain, route: "${route}", whole flow took ${seconds} s`);

  const provider = new JsonRpcProvider("http://127.0.0.1:8545");
  const { pool, chainId } = await (await fetch("http://localhost:4173/api/config")).json();
  const usdt = await new Contract(pool, ["function usdt() view returns (address)"], provider).usdt();
  const balance = await new Contract(usdt, ["function balanceOf(address) view returns (uint256)"], provider).balanceOf(recipient);
  assert.equal(balance, 495n * 10n ** 18n);
  assert.equal(await provider.getBalance(recipient), 0n);
  provider.destroy();
  step(`on chain ${chainId}, the new wallet holds 495 USDT and has never held gas`);

  await page.getByRole("button", { name: "Start another transfer" }).click();
  await page.getByText("I already have a note").click();
  await page.getByLabel("Your note").fill(note);
  await page.getByRole("button", { name: "Open note" }).click();
  await page.getByLabel("Send to this BNB Chain wallet").fill(Wallet.createRandom().address);
  await page.getByRole("button", { name: "Withdraw 495 USDT" }).click();
  await page.getByText("This note was already withdrawn.").waitFor({ timeout: 40_000 });
  step("withdrawing the same note again is refused with a clear message");

  await page.setViewportSize({ width: 375, height: 800 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "page overflows at 375 px");
  await shot("6-mobile");
  step("no sideways scrolling at 375 px");
  assert.deepEqual(problems.filter((p) => !p.includes("400 (Bad Request)")), []);
  step("no browser errors");
} finally {
  await browser.close();
  demo.removeAllListeners("exit");
  demo.kill();
}
process.exit(0);
