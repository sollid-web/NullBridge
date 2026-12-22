#!/usr/bin/env bash
# Rebuilds what is generated from circuits/src/main.nr: the Solidity verifier and the compiled circuit.
#
#   scripts/build-circuit.sh            write the new files into the repo, plus a fresh proof fixture
#   scripts/build-circuit.sh --verify   change nothing; fail unless the rebuild matches the committed files
#
# The verifier and circuit rebuild byte for byte with the exact tools below. The proof fixture does not:
# proofs are randomized, which is what makes them zero-knowledge.
set -euo pipefail
cd "$(dirname "$0")/.."

NARGO_VERSION="1.1.0"
NOIR_COMMIT="c6a4fedf2c61d6384a3505cfc5cff5aaafa15dfa"
BB_JS_VERSION="5.3.0"               # the npm package
BB_VERSION="5.3.0-nightly.20261020" # what the bb binary inside that package calls itself

fail() { echo "FAIL: $*" >&2; exit 1; }
bb() { node node_modules/@aztec/bb.js/dest/node/bin/index.js "$@"; }

command -v nargo >/dev/null || fail "nargo is not installed. Run: noirup --version $NARGO_VERSION"
nargo --version | grep -qxF "noirc version = $NARGO_VERSION+$NOIR_COMMIT" ||
  fail "need nargo $NARGO_VERSION ($NOIR_COMMIT), found: $(nargo --version | tr '\n' ' ')"
[ "$(node -p 'require("./node_modules/@aztec/bb.js/package.json").version')" = "$BB_JS_VERSION" ] ||
  fail "need @aztec/bb.js $BB_JS_VERSION. Run: npm ci"
[ "$(bb --version)" = "$BB_VERSION" ] || fail "need bb $BB_VERSION, found $(bb --version)"

# Always compile a clean copy, so leftovers in circuits/target cannot influence the result.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -r circuits/Nargo.toml circuits/src "$work/"
(cd "$work" && nargo compile >/dev/null)
bb write_vk -b "$work/target/nullbridge.json" -o "$work/target" -t evm >/dev/null 2>&1
bb write_solidity_verifier -k "$work/target/vk" -o "$work/HonkVerifier.sol" -t evm --optimized >/dev/null 2>&1
node -e '
  const fs = require("fs");
  const { noir_version, abi, bytecode } = JSON.parse(fs.readFileSync(process.argv[1]));
  fs.writeFileSync(process.argv[2], JSON.stringify({ noir_version, abi, bytecode }) + "\n");' \
  "$work/target/nullbridge.json" "$work/circuit.json"

if [ "${1:-}" = "--verify" ]; then
  for pair in "HonkVerifier.sol contracts/src/HonkVerifier.sol" "circuit.json shared/circuit.json"; do
    read -r built committed <<<"$pair"
    cmp "$work/$built" "$committed" || fail "$committed was not built from circuits/src/main.nr with the pinned tools"
    echo "identical  $(sha256sum "$committed")"
  done
else
  cp "$work/HonkVerifier.sol" contracts/src/HonkVerifier.sol
  cp "$work/circuit.json" shared/circuit.json
  node scripts/make-proof-fixture.ts
fi
