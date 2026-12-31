import express from "express";
import { createHmac, timingSafeEqual } from "node:crypto";

export function billingApp(db, provider, signingKey, { broken = false } = {}) {
  const app = express();
  app.post("/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
    const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(req.get("Stripe-Signature") || "");
    if (!match || !Buffer.isBuffer(req.body) || Math.abs(Date.now() / 1000 - Number(match[1])) > 300) {
      return res.sendStatus(400);
    }
    const expected = createHmac("sha256", signingKey).update(match[1] + ".").update(req.body).digest();
    if (!timingSafeEqual(expected, Buffer.from(match[2], "hex"))) return res.sendStatus(400);
    const event = JSON.parse(req.body);
    if (event.type === "charge.refunded" || event.type === "refund.created") {
      await db.query("INSERT INTO notification_attempts(event_id) VALUES ($1)", [event.id]);
      await db.query("INSERT INTO notifications(event_id) VALUES ($1) ON CONFLICT DO NOTHING", [event.id]);
    }
    if (event.type === "product.created") {
      await db.query("INSERT INTO webhook_fence VALUES ($1)", [event.data.object.id]);
    }
    res.sendStatus(202);
  });
  app.post("/orders/:id/refund", express.json(), async (req, res) => {
    const { charge } = req.body;
    const key = `refund:${req.params.id}`;
    let response = await provider("/v1/refunds", { charge, amount: "100" }, key);
    if (response.status === 502) {
      response = await provider("/v1/refunds", { charge, amount: "100" }, broken ? key + ":retry" : key);
    }
    if (!response.ok) return res.sendStatus(502);
    const refund = await response.json();
    await db.query("INSERT INTO refund_ledger(order_id, refund_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [req.params.id, refund.id]);
    res.json({ id: refund.id });
  });
  return app;
}
