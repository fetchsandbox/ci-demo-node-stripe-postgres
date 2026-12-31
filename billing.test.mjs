import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { billingApp } from "./app.mjs";

test("refund recovers after acceptance and repeated signed webhook writes once per event", async t => {
  const base = process.env.STRIPE_API_BASE;
  const key = process.env.STRIPE_API_KEY;
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  assert.ok(base && key && secret && process.env.DATABASE_URL);
  const database = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await database.connect();
  t.after(() => database.end());
  await database.query(`
    CREATE TABLE refund_ledger(order_id text PRIMARY KEY, refund_id text NOT NULL);
    CREATE TABLE notifications(event_id text PRIMARY KEY);
    CREATE TABLE notification_attempts(event_id text NOT NULL);
    CREATE TABLE webhook_fence(product_id text NOT NULL);
    CREATE TABLE observed_provider(refunds integer NOT NULL);
  `);
  async function stripe(path, params, idempotency) {
    const headers = { Authorization: `Bearer ${key}` };
    if (idempotency) headers["Idempotency-Key"] = idempotency;
    const url = base.replace(/\/$/, "") + path;
    return fetch(url, { method: params ? "POST" : "GET", headers,
      body: params ? new URLSearchParams(params) : undefined, redirect: "error", signal: AbortSignal.timeout(10_000) });
  }
  let dropped = false;
  let firstRefund;
  const provider = async (path, body, idempotency) => {
    const response = await stripe(path, body, idempotency);
    if (!dropped && response.ok) {
      firstRefund = (await response.json()).id;
      dropped = true;
      // The runner hides the upstream success from the app after the twin committed.
      return new Response("", { status: 502 });
    }
    return response;
  };
  const server = billingApp(database, provider, secret, { broken: process.env.FS_DEMO_BROKEN === "1" })
    .listen(39019, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(done => server.close(done)));
  const paid = await stripe("/v1/payment_intents", { amount: "1200", currency: "usd", payment_method: "pm_card_visa" });
  assert.equal(paid.status, 200);
  const id = (await paid.json()).id;
  const confirm = await stripe(`/v1/payment_intents/${id}/confirm`, { payment_method: "pm_card_visa" });
  assert.equal(confirm.status, 200);
  const charge = (await confirm.json()).latest_charge;
  assert.ok(charge);
  const result = await fetch("http://127.0.0.1:39019/orders/order-a/refund", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ charge }),
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(result.status, 200);
  assert.ok(dropped);
  const finalRefund = (await result.json()).id;
  const list = await stripe(`/v1/refunds?charge=${encodeURIComponent(charge)}`);
  assert.equal(list.status, 200);
  const refunds = (await list.json()).data;
  assert.ok(Array.isArray(refunds));
  await database.query("INSERT INTO observed_provider VALUES ($1)", [refunds.length]);
  // Leave the receiver up until the final event in this batch was replayed twice.
  const fence = await stripe("/v1/products", { name: "Local delivery fence" });
  assert.equal(fence.status, 200);
  const product = (await fence.json()).id;
  const until = Date.now() + 20_000;
  let acknowledged = 0;
  while (Date.now() < until) {
    const result = await database.query("SELECT COUNT(*) AS n FROM webhook_fence WHERE product_id = $1", [product]);
    acknowledged = Number(result.rows[0].n);
    if (acknowledged >= 2) break;
    await delay(100);
  }
  assert.equal(acknowledged, 2, "Expected both signed deliveries of the batch fence");
  assert.equal(refunds.length, 1, "Only one remote refund is allowed");
  assert.equal(finalRefund, firstRefund, "Retry must recover the original refund");
});
