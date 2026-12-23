// Downloads the prover's public setup data once, at build time, so the app can serve it itself.
// Otherwise every browser would fetch it from Aztec's servers just before its first withdrawal: a direct
// connection that shows the user's IP address, and a live demo that depends on someone else's server.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HOSTS = ["https://crs.aztec-cdn.foundation", "https://crs.aztec-labs.com"];
const TARGET = join(import.meta.dirname, "../web/public/crs");
// The sizes bb.js asks for: 2^19 and 2^16 points.
const FILES = [
  { name: "g1_compressed.dat", bytes: 2 ** 19 * 32, sha256: "1d03ebeb73e1a6d426e44a2ccc88b04125ca185ab9d1679817380502a723fa80" },
  { name: "grumpkin_g1_v2.dat", bytes: 2 ** 16 * 64, sha256: "64236c9455e75aeea77a94587ea607eed2e978d2609a421d66bf10bb9698b8fd" },
  { name: "g2.dat", bytes: 128, sha256: "01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f" },
];
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function download(name: string, bytes: number) {
  for (const host of HOSTS) {
    try {
      const response = await fetch(`${host}/${name}`, { headers: { range: `bytes=0-${bytes - 1}` }, signal: AbortSignal.timeout(60_000) });
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
    } catch { /* try the other host */ }
  }
  throw new Error(`Could not download ${name} from ${HOSTS.join(" or ")}.`);
}

mkdirSync(TARGET, { recursive: true });
await Promise.all(FILES.map(async ({ name, bytes, sha256 }) => {
  const path = join(TARGET, name);
  if (existsSync(path) && hash(readFileSync(path)) === sha256) return;
  const data = await download(name, bytes);
  if (hash(data) !== sha256) throw new Error(`${name} is not the file we expect (sha256 ${hash(data)}).`);
  writeFileSync(path, data);
}));
console.log("prover setup data is in web/public/crs");
