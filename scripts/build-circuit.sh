#!/usr/bin/env bash
# Rebuilds everything derived from circuits/src/main.nr. Needs nargo 1.1.0 on PATH; bb comes from npm.
# Commit the three outputs together: they are only valid as a set.
set -euo pipefail
cd "$(dirname "$0")/.."
bb() { node node_modules/@aztec/bb.js/dest/node/bin/index.js "$@"; }

(cd circuits && nargo check && nargo test && nargo compile)
bb write_vk -b circuits/target/nullbridge.json -o circuits/target -t evm
bb write_solidity_verifier -k circuits/target/vk -o contracts/src/HonkVerifier.sol -t evm --optimized
node -e '
  const fs = require("fs");
  const { noir_version, abi, bytecode } = JSON.parse(fs.readFileSync("circuits/target/nullbridge.json"));
  fs.writeFileSync("shared/circuit.json", JSON.stringify({ noir_version, abi, bytecode }) + "\n");'
node scripts/make-proof-fixture.ts
