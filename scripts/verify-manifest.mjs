// Validate server.json and .claude-plugin/marketplace.json with Blood 0.0.21 blood-mcp-http WASM.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runBloodJson } from "./wasi-runner.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(root, "scripts/blood-mcp-http.wasm")));

let failed = 0;
const check = (ok, label, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
  if (!ok) failed++;
};

for (const rel of ["server.json", ".claude-plugin/marketplace.json"]) {
  const full = path.join(root, rel);
  const raw = fs.readFileSync(full, "utf8");
  const res = runBloodJson(wasm, { op: "validate_json", payload_json: raw });
  check(res.json?.valid === true, `strict RFC 8259 JSON: ${rel}`, res.json?.detail || "");
}

const serverSchema = JSON.stringify({
  type: "object",
  required: ["name", "version", "remotes"],
  properties: {
    name: { type: "string" },
    version: { type: "string" },
    remotes: { type: "array" },
  },
});
const serverRaw = fs.readFileSync(path.join(root, "server.json"), "utf8");
const sch = runBloodJson(wasm, { op: "validate_schema", schema_json: serverSchema, instance_json: serverRaw });
check(sch.json?.valid === true, "server.json matches required MCP manifest schema", sch.json?.detail || "");

const conf = runBloodJson(wasm, { op: "conformance" });
check(conf.json?.summary?.passed === true, "blood-mcp-http self-conformance", `${conf.json?.summary?.total ?? 0} checks`);

process.exit(failed === 0 ? 0 : 1);
