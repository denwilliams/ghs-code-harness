/**
 * Token-usage report over time. Reads data/usage.jsonl and summarises totals
 * by day, by role, and by model.
 *
 *   npm run usage              # full report
 *   docker exec harness npm run usage   # against the running container's volume
 */
import { readFile } from "node:fs/promises";
import { usageFile, type UsageRecord } from "./usage.js";

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

function bucket(records: UsageRecord[], keyOf: (r: UsageRecord) => string) {
  const m = new Map<string, { total: number; input: number; output: number; cost: number; runs: number }>();
  for (const r of records) {
    const k = keyOf(r);
    const b = m.get(k) ?? { total: 0, input: 0, output: 0, cost: 0, runs: 0 };
    b.total += r.total;
    b.input += r.input;
    b.output += r.output;
    b.cost += r.cost;
    b.runs += 1;
    m.set(k, b);
  }
  return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function table(title: string, rows: ReturnType<typeof bucket>) {
  console.log(`\n${title}`);
  console.log("  key                 runs        input       output        total     est.$");
  for (const [k, b] of rows) {
    console.log(
      `  ${k.padEnd(18)} ${String(b.runs).padStart(5)} ${fmt(b.input).padStart(12)} ${fmt(b.output).padStart(12)} ${fmt(b.total).padStart(12)} ${b.cost.toFixed(2).padStart(9)}`,
    );
  }
}

async function main(): Promise<void> {
  let lines: string[];
  try {
    lines = (await readFile(usageFile(), "utf8")).split("\n").filter(Boolean);
  } catch {
    console.log("No usage recorded yet (data/usage.jsonl not found).");
    return;
  }
  const records = lines.map((l) => JSON.parse(l) as UsageRecord);

  const total = records.reduce((s, r) => s + r.total, 0);
  const cost = records.reduce((s, r) => s + r.cost, 0);
  console.log(`Token usage — ${records.length} runs, ${fmt(total)} total tokens, ~$${cost.toFixed(2)} (list-price est.)`);

  table("By day:", bucket(records, (r) => r.ts.slice(0, 10)));
  table("By role:", bucket(records, (r) => r.role ?? r.kind));
  table("By model:", bucket(records, (r) => r.model));
}

void main();
