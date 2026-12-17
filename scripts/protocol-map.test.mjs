import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ipcPath = path.join(root, "apps/desktop/contracts/ipc.ts");
const mapPath = path.join(root, "refactor-native-linux/protocol-map.json");
const docPath = path.join(root, "refactor-native-linux/14-protocolo-pi-core.md");

const ALLOWED_TYPES = new Set(["request", "event", "notification", "local"]);
const ALLOWED_OWNERS = new Set(["pi-core", "tauri-shell"]);

function readSourceChannels() {
  const source = readFileSync(ipcPath, "utf8");
  const block = source.match(/export const desktopIpc\s*=\s*\{([\s\S]*?)\}\s*as const;/);
  assert.ok(block, "desktopIpc block not found in apps/desktop/contracts/ipc.ts");
  const entries = [...block[1].matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:\s*"([^"]+)"\s*,?\s*$/gm)].map(
    (match) => ({ key: match[1], channel: match[2] }),
  );
  assert.ok(entries.length > 0, "desktopIpc parse produced no channels");
  assert.equal(
    new Set(entries.map((entry) => entry.key)).size,
    entries.length,
    "desktopIpc has duplicate keys",
  );
  assert.equal(
    new Set(entries.map((entry) => entry.channel)).size,
    entries.length,
    "desktopIpc has duplicate channel names",
  );
  return entries;
}

function duplicates(values) {
  const seen = new Set();
  const repeated = new Set();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return [...repeated].sort();
}

function compareChannels(label, entries, sourceEntries) {
  const expected = new Map(sourceEntries.map((entry) => [entry.key, entry.channel]));
  const entryKeys = new Set(entries.map((entry) => entry.key));
  const missing = sourceEntries
    .filter((entry) => !entryKeys.has(entry.key))
    .map((entry) => `${entry.key} (${entry.channel})`)
    .sort();
  const extra = entries
    .filter((entry) => !expected.has(entry.key))
    .map((entry) => `${entry.key} (${entry.channel})`)
    .sort();
  const mismatched = entries
    .filter((entry) => expected.has(entry.key) && expected.get(entry.key) !== entry.channel)
    .map(
      (entry) => `${entry.key}: esperado ${expected.get(entry.key)}, encontrado ${entry.channel}`,
    )
    .sort();
  const duplicateKeys = duplicates(entries.map((entry) => entry.key));
  const duplicateChannels = duplicates(entries.map((entry) => entry.channel));
  const matched = entries.filter((entry) => expected.get(entry.key) === entry.channel).length;

  console.log(`${label}: ${matched}/${sourceEntries.length} canais`);

  assert.deepEqual(missing, [], `${label}: canais faltando`);
  assert.deepEqual(extra, [], `${label}: canais sobrando`);
  assert.deepEqual(mismatched, [], `${label}: nome do canal divergente`);
  assert.deepEqual(duplicateKeys, [], `${label}: chaves duplicadas`);
  assert.deepEqual(duplicateChannels, [], `${label}: canais duplicados`);
}

test("protocol-map.json lista exatamente os 136 canais de desktopIpc", () => {
  const sourceEntries = readSourceChannels();
  const map = JSON.parse(readFileSync(mapPath, "utf8"));
  assert.ok(Array.isArray(map.channels), "protocol-map.json deve ter channels como array");
  assert.equal(
    typeof map.protocol?.version,
    "number",
    "protocol-map.json deve ter protocol.version",
  );
  assert.equal(map.protocol?.framing, "ndjson", "protocol-map.json deve declarar framing ndjson");

  const entries = map.channels.map((entry, index) => {
    const where = `protocol-map.json channels[${index}]`;
    assert.equal(typeof entry.key, "string", `${where}.key deve ser string`);
    assert.equal(typeof entry.channel, "string", `${where}.channel deve ser string`);
    assert.ok(ALLOWED_TYPES.has(entry.type), `${where}.type inválido: ${entry.type}`);
    assert.ok(ALLOWED_OWNERS.has(entry.owner), `${where}.owner inválido: ${entry.owner}`);
    assert.equal(entry.rpc, entry.channel, `${where}.rpc deve ser o nome do canal`);
    return { key: entry.key, channel: entry.channel };
  });

  compareChannels("Contrato IPC (mapa)", entries, sourceEntries);
});

test("tabela de 14-protocolo-pi-core.md lista exatamente os 136 canais", () => {
  const sourceEntries = readSourceChannels();
  const doc = readFileSync(docPath, "utf8");
  const entries = [];
  for (const line of doc.split(/\r?\n/)) {
    const match = line.match(/^\|\s*`([^`]+)`\s*\|\s*`((?:pi-gui|app):[^`]+)`\s*\|/);
    if (match) entries.push({ key: match[1], channel: match[2] });
  }

  compareChannels("Contrato IPC (tabela)", entries, sourceEntries);
});
