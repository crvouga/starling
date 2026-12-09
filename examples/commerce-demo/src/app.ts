import { createFleet, postgresParticipant } from "@crvouga/mockingbird-fleet/in-process";
import { createRuntime as createAwsRuntime } from "@crvouga/mockingbird-service-aws";
import { Database as PostgresDatabase, Snapshot as PostgresSnapshot } from "@crvouga/mockingbird-service-postgres";
import { createRuntime as createResendRuntime } from "@crvouga/mockingbird-service-resend";
import { createRuntime as createStripeRuntime } from "@crvouga/mockingbird-service-stripe";
import { Hono } from "hono";

export interface CommerceOrder {
  readonly id: string;
  readonly customerEmail: string;
  readonly productSku: string;
  readonly quantity: number;
  readonly amountCents: number;
  readonly stripePaymentIntentId: string;
  readonly receiptS3Key: string;
  readonly emailMessageId: string;
  readonly status: string;
  readonly createdAt: string;
}

export function createCommerceFleet() {
  return createFleet({
    services: {
      postgres: {
        version: "3.27.1",
        protocol: "postgres",
        create: () =>
          postgresParticipant({
            create: () => new PostgresDatabase(),
            decode: PostgresSnapshot.decode,
            database: "lark_goods",
          }),
      },
      aws: {
        version: "0.21.1",
        protocol: "http",
        create: () => createAwsRuntime(),
      },
      stripe: {
        version: "3.23.1",
        protocol: "http",
        create: () => createStripeRuntime(),
      },
      resend: {
        version: "3.21.1",
        protocol: "http",
        create: () => createResendRuntime(),
      },
    },
  });
}

export type CommerceFleet = ReturnType<typeof createCommerceFleet>;

export async function seedCommerceFleet(fleet: CommerceFleet): Promise<void> {
  // 1. Seed PostgreSQL schema + catalog
  await fleet.run("postgres", (pg) => {
    const db = pg.value();
    db.query(`
      CREATE TABLE IF NOT EXISTS products (
        sku TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        price_cents INTEGER NOT NULL,
        stock INTEGER NOT NULL
      )
    `);
    db.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_email TEXT NOT NULL,
        product_sku TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        amount_cents INTEGER NOT NULL,
        stripe_payment_intent_id TEXT NOT NULL,
        receipt_s3_key TEXT NOT NULL,
        email_message_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    const existing = db.query("SELECT sku FROM products");
    if (existing.length === 0) {
      db.query(
        "INSERT INTO products (sku, name, price_cents, stock) VALUES ('LARK-MUG', 'Ceramic Pour-Over Mug', 3200, 24)",
      );
      db.query(
        "INSERT INTO products (sku, name, price_cents, stock) VALUES ('LARK-LAMP', 'Anodized Desk Lamp', 14800, 12)",
      );
      db.query(
        "INSERT INTO products (sku, name, price_cents, stock) VALUES ('LARK-NOTE', 'Dot-Grid Field Notebook', 1800, 60)",
      );
    }
  });

  // 2. Ensure S3 receipts bucket exists in Mockingbird AWS emulator
  const createBucketRes = await fleet.fetch(
    "aws",
    new Request("http://aws.mockingbird.test/lark-receipts", { method: "PUT" }),
  );
  await createBucketRes.text();
}

export function createCommerceDemoApp(fleet: CommerceFleet) {
  const app = new Hono();

  app.get("/health", async (c) => {
    const products = await fleet.run("postgres", (pg) =>
      pg.value().query("SELECT COUNT(*)::int AS count FROM products"),
    );
    return c.json({
      ok: true,
      app: "lark-goods",
      services: ["postgres", "aws", "stripe", "resend"],
      productCount: Number(products[0]?.count ?? 0),
    });
  });

  app.get("/api/products", async (c) => {
    const rows = await fleet.run("postgres", (pg) =>
      pg.value().query("SELECT sku, name, price_cents, stock FROM products ORDER BY sku ASC"),
    );
    return c.json({ products: rows });
  });

  app.get("/api/orders", async (c) => {
    const rows = await fleet.run("postgres", (pg) =>
      pg
        .value()
        .query(
          "SELECT id, customer_email, product_sku, quantity, amount_cents, stripe_payment_intent_id, receipt_s3_key, email_message_id, status, created_at FROM orders ORDER BY created_at DESC",
        ),
    );
    return c.json({ orders: rows });
  });

  app.get("/api/receipts/:orderId", async (c) => {
    const orderId = c.req.param("orderId").replace(/[^A-Za-z0-9_-]/g, "");
    const res = await fleet.fetch(
      "aws",
      new Request(`http://aws.mockingbird.test/lark-receipts/receipts/${orderId}.json`),
    );
    if (!res.ok) return c.json({ error: "Receipt not found" }, 404);
    const body = await res.text();
    return c.json(JSON.parse(body));
  });

  /**
   * Full 4-service checkout exercising:
   * 1. PostgreSQL inventory lookup & order persistence
   * 2. Stripe PaymentIntent creation & confirmation
   * 3. S3 JSON receipt upload (`lark-receipts/receipts/<orderId>.json`)
   * 4. Resend transactional confirmation email
   */
  app.post("/api/checkout", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      customerEmail?: string;
      sku?: string;
      quantity?: number;
    };
    const customerEmail = (body.customerEmail ?? "buyer@example.com").trim();
    const sku = (body.sku ?? "LARK-MUG").trim();
    const quantity = Math.max(1, Math.min(20, Number(body.quantity ?? 1)));

    const productRows = await fleet.run("postgres", (pg) =>
      pg
        .value()
        .query(
          `SELECT sku, name, price_cents, stock FROM products WHERE sku = '${sku.replace(/'/g, "''")}'`,
        ),
    );
    const product = productRows[0];
    if (!product) return c.json({ error: `Unknown SKU '${sku}'` }, 404);

    const unitPrice = Number(product.price_cents);
    const amountCents = unitPrice * quantity;
    const orderId = `ord_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    // Step 1: Charge via Mockingbird Stripe emulator
    const stripeForm = new URLSearchParams({
      amount: String(amountCents),
      currency: "usd",
      confirm: "true",
      payment_method: "pm_card_visa",
      "metadata[order_id]": orderId,
      "metadata[sku]": sku,
    });
    const stripeRes = await fleet.fetch(
      "stripe",
      new Request("http://stripe.mockingbird.test/v1/payment_intents", {
        method: "POST",
        headers: {
          authorization: "Bearer sk_test_mockingbird",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: stripeForm.toString(),
      }),
    );
    const stripeData = (await stripeRes.json()) as { id?: string; status?: string; error?: { message?: string } };
    if (!stripeRes.ok || !stripeData.id) {
      return c.json(
        { error: stripeData.error?.message ?? `Stripe failed (${stripeRes.status})` },
        502,
      );
    }

    // Step 2: Store receipt object in Mockingbird S3 (AWS emulator)
    const receiptKey = `receipts/${orderId}.json`;
    const receiptDoc = {
      orderId,
      customerEmail,
      sku,
      productName: String(product.name),
      quantity,
      amountCents,
      stripePaymentIntentId: stripeData.id,
      issuedAt: new Date().toISOString(),
    };
    const s3Res = await fleet.fetch(
      "aws",
      new Request(`http://aws.mockingbird.test/lark-receipts/${receiptKey}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(receiptDoc, null, 2),
      }),
    );
    await s3Res.text();
    if (!s3Res.ok) {
      return c.json({ error: `S3 receipt upload failed (${s3Res.status})` }, 502);
    }

    // Step 3: Send order confirmation email via Mockingbird Resend emulator
    const resendRes = await fleet.fetch(
      "resend",
      new Request("http://resend.mockingbird.test/emails", {
        method: "POST",
        headers: {
          authorization: "Bearer re_test_mockingbird",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: "orders@larkgoods.example",
          to: [customerEmail],
          subject: `Order confirmed: ${orderId}`,
          html: `<p>Thanks for ordering ${quantity} × ${String(product.name)} ($${(amountCents / 100).toFixed(2)}).</p><p>Receipt: ${receiptKey}</p>`,
        }),
      }),
    );
    const resendData = (await resendRes.json()) as { id?: string };
    const emailMessageId = resendData.id ?? "email_sent";

    // Step 4: Persist order and decrement stock in Mockingbird PostgreSQL emulator
    const createdAt = new Date().toISOString();
    await fleet.run("postgres", (pg) => {
      const db = pg.value();
      db.query(
        `INSERT INTO orders (id, customer_email, product_sku, quantity, amount_cents, stripe_payment_intent_id, receipt_s3_key, email_message_id, status, created_at)
         VALUES ('${orderId}', '${customerEmail.replace(/'/g, "''")}', '${sku.replace(/'/g, "''")}', ${quantity}, ${amountCents}, '${stripeData.id}', '${receiptKey}', '${emailMessageId}', 'paid', '${createdAt}')`,
      );
      db.query(
        `UPDATE products SET stock = GREATEST(0, stock - ${quantity}) WHERE sku = '${sku.replace(/'/g, "''")}'`,
      );
    });

    const order: CommerceOrder = {
      id: orderId,
      customerEmail,
      productSku: sku,
      quantity,
      amountCents,
      stripePaymentIntentId: stripeData.id,
      receiptS3Key: receiptKey,
      emailMessageId,
      status: "paid",
      createdAt,
    };
    return c.json({ order, receipt: receiptDoc }, 201);
  });

  // Clean interactive HTML storefront rendered inside Starling's isolated Preview Viewer!
  app.get("/", async (c) => {
    const products = await fleet.run("postgres", (pg) =>
      pg.value().query("SELECT sku, name, price_cents, stock FROM products ORDER BY sku ASC"),
    );
    const orders = await fleet.run("postgres", (pg) =>
      pg
        .value()
        .query("SELECT id, customer_email, product_sku, amount_cents, stripe_payment_intent_id FROM orders ORDER BY created_at DESC LIMIT 8"),
    );
    const ticket = c.req.query("ticket") ?? "";
    const qs = ticket ? `?ticket=${encodeURIComponent(ticket)}` : "";
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Lark Goods — Starling Preview</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 20px; background: #fafafa; color: #18181b; }
    .wrap { max-width: 720px; margin: 0 auto; }
    header { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid #e4e4e7; padding-bottom: 12px; margin-bottom: 16px; }
    .badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #e0f2fe; color: #0369a1; font-weight: 600; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
    .card { background: #fff; border: 1px solid #e4e4e7; border-radius: 10px; padding: 14px; }
    button { background: #18181b; color: #fff; border: 0; border-radius: 7px; padding: 8px 12px; font-size: 13px; cursor: pointer; width: 100%; margin-top: 10px; }
    button:hover { opacity: 0.9; }
    input { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid #d4d4d8; border-radius: 7px; margin-bottom: 12px; }
    .status { margin-top: 12px; font-size: 13px; color: #15803d; min-height: 20px; }
    ul { padding-left: 18px; font-size: 13px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div><strong>Lark Goods</strong> <span style="color:#71717a;font-size:13px;">Example Storefront</span></div>
      <span class="badge">Postgres · S3 · Stripe · Resend (Mockingbird)</span>
    </header>
    <label for="email" style="font-size:12px;color:#52525b;">Customer email</label>
    <input id="email" type="email" value="ada@larkgoods.example" />
    <div class="grid">
      ${products
        .map(
          (p) => `<div class="card">
        <div style="font-weight:600;font-size:14px;">${String(p.name)}</div>
        <div style="font-size:12px;color:#71717a;margin-top:4px;">${String(p.sku)} · $${(Number(p.price_cents) / 100).toFixed(2)} · ${String(p.stock)} in stock</div>
        <button onclick="checkout('${String(p.sku)}')">Buy now</button>
      </div>`,
        )
        .join("")}
    </div>
    <div id="status" class="status"></div>
    <h3 style="margin-top:24px;font-size:14px;">Recent Orders (${orders.length})</h3>
    <ul id="orders">
      ${orders
        .map(
          (o) =>
            `<li><code>${String(o.id)}</code> — ${String(o.product_sku)} ($${(Number(o.amount_cents) / 100).toFixed(2)}) · ${String(o.customer_email)} · Stripe <code>${String(o.stripe_payment_intent_id)}</code></li>`,
        )
        .join("")}
    </ul>
  </div>
  <script>
    const base = window.location.pathname.replace(/\\/+$/, '');
    const qs = ${JSON.stringify(qs)};
    async function checkout(sku) {
      const status = document.getElementById('status');
      status.textContent = 'Processing checkout via Stripe + S3 + Postgres + Resend...';
      const email = document.getElementById('email').value;
      const res = await fetch(base + '/api/checkout' + qs, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ customerEmail: email, sku, quantity: 1 })
      });
      const data = await res.json();
      if (!res.ok) { status.style.color = '#b91c1c'; status.textContent = data.error || 'Checkout failed'; return; }
      status.style.color = '#15803d';
      status.textContent = 'Order ' + data.order.id + ' paid (' + data.order.stripePaymentIntentId + '), receipt saved to S3, email sent!';
      setTimeout(() => window.location.reload(), 450);
    }
  </script>
</body>
</html>`;
    return c.html(html);
  });

  return app;
}
