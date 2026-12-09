import { describe, expect, it } from "vitest";
import {
  createCommerceDemoApp,
  createCommerceFleet,
  seedCommerceFleet,
} from "../examples/commerce-demo/src/app.ts";

describe("Lark Goods representative example app (Postgres + S3 + Stripe + Resend via Mockingbird)", () => {
  it("runs a full 4-service checkout and round-trips state across Mockingbird archive export/import", async () => {
    const fleet = createCommerceFleet();
    try {
      await seedCommerceFleet(fleet);
      const app = createCommerceDemoApp(fleet);
      const notifications = await fleet.dashboard({ title: "Lark Goods Test" });

      // 1. Health check verifies PostgreSQL seed
      const healthRes = await app.request("http://lark.test/health");
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; productCount: number };
      expect(health.ok).toBe(true);
      expect(health.productCount).toBe(3);

      // 2. Execute checkout across PostgreSQL, Stripe, S3 (AWS), and Resend
      const checkoutRes = await app.request("http://lark.test/api/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          customerEmail: "ada@larkgoods.example",
          sku: "LARK-LAMP",
          quantity: 2,
        }),
      });
      expect(checkoutRes.status).toBe(201);
      const { order } = (await checkoutRes.json()) as {
        order: {
          id: string;
          amountCents: number;
          stripePaymentIntentId: string;
          receiptS3Key: string;
          emailMessageId: string;
        };
      };
      expect(order.amountCents).toBe(29600);
      expect(order.stripePaymentIntentId).toMatch(/^pi_/);
      expect(order.receiptS3Key).toBe(`receipts/${order.id}.json`);

      // 3. Verify receipt exists in Mockingbird S3
      const receiptRes = await app.request(`http://lark.test/api/receipts/${order.id}`);
      expect(receiptRes.status).toBe(200);
      const receipt = (await receiptRes.json()) as { orderId: string; amountCents: number };
      expect(receipt.orderId).toBe(order.id);
      expect(receipt.amountCents).toBe(29600);

      // 4. Verify confirmation email captured in Mockingbird Notifications harness
      const captured = await notifications.list();
      expect(captured.some((n: any) => n.to === "ada@larkgoods.example")).toBe(true);

      // 5. Export portable Mockingbird archive, reset fleet, re-import archive, and verify Postgres + S3 survived!
      const archive = await fleet.export();
      await fleet.control(
        new Request("http://fleet.test/__admin/fleet/namespaces/default/reset", {
          method: "POST",
        }),
      );
      await fleet.import(archive);

      const ordersAfterRestore = await app.request("http://lark.test/api/orders");
      const ordersData = (await ordersAfterRestore.json()) as {
        orders: Array<{ id: string }>;
      };
      expect(ordersData.orders.some((o) => o.id === order.id)).toBe(true);

      const receiptAfterRestore = await app.request(`http://lark.test/api/receipts/${order.id}`);
      expect(receiptAfterRestore.status).toBe(200);
    } finally {
      await fleet.dispose();
    }
  });
});
