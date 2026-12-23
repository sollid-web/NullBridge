import { defineConfig } from "vite";

const CRS_HOSTS = /'https:\/\/crs\.aztec[^']*'/g;

export default defineConfig({
  root: import.meta.dirname,
  build: { outDir: "dist", emptyOutDir: true, target: "esnext", chunkSizeWarningLimit: 20_000 },
  optimizeDeps: { exclude: ["@aztec/bb.js", "@noir-lang/noir_js", "@noir-lang/acvm_js", "@noir-lang/noirc_abi"] },
  plugins: [{
    // The prover would download its setup data from Aztec. We serve it ourselves: see scripts/fetch-crs.ts.
    name: "local-prover-setup",
    transform(code, id) {
      if (!id.endsWith("/crs/net_crs.js")) return;
      if (code.match(CRS_HOSTS)?.length !== 2) this.error("bb.js changed how it downloads its setup data");
      return { code: code.replace(CRS_HOSTS, "'/crs'"), map: null };
    },
  }],
});
