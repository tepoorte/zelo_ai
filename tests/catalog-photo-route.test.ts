import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";
import { catalogPhotoPath, readCatalogPhotoBytes } from "../src/commerce/product-photo.js";
import { request } from "./http-fixture.js";

test("authenticated gallery serves only a current eligible product picture with no account credentials upstream", async t => {
  const productId = "012345678901234567890123", fileId = "photo & été.jpg";
  const route = catalogPhotoPath(productId, fileId)!;
  const calls: string[] = [];
  let active = true, shopId = "epicerie";
  const server = createApp({ ENHANCED_DATA_DIR: ":memory:", SWISSDATA_BASE_URL: "https://shop.test/api",
    SWISSDATA_API_KEY: "shop-fixture", SWISSDATA_SHOP_ID: "epicerie" }, {
    login: async () => ({ userId: "user", token: "account-fixture" }),
    swissdataFetch: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://shop.test");
      assert.equal(url.pathname, "/api/shop/epicerie/product/" + productId);
      assert.equal(url.searchParams.get("apiKey"), "shop-fixture");
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      assert.equal(init?.redirect, "error");
      if (!url.searchParams.has("download")) {
        calls.push("product");
        return Response.json({ _id: productId, name: "Pain", type: "sell", active, shopId, pictures: [{filename:fileId}] });
      }
      calls.push("picture");
      assert.equal(url.searchParams.get("download"), "pictures");
      assert.equal(url.searchParams.get("fileId"), fileId);
      assert.equal(url.searchParams.get("preview"), "640:640");
      return new Response(Uint8Array.of(255,216,255,224,0,16), {headers:{"content-type":"image/jpeg"}});
    },
  });
  t.after(() => server.close());
  assert.equal((await request(server.app, route)).status, 401);
  assert.deepEqual(calls, []);
  const loggedIn = await request(server.app, "/ai/login", {username:"fixture",password:"secret"});
  const auth = { cookie: String(loggedIn.headers["set-cookie"]).split(";")[0]! };
  const fetched = await request(server.app, route, undefined, auth);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers["content-type"], "image/jpeg");
  assert.match(String(fetched.headers["cache-control"]), /^private/);
  assert.equal((await request(server.app, catalogPhotoPath(productId, "different")!, undefined, auth)).status, 404);
  active = false;
  assert.equal((await request(server.app, route, undefined, auth)).status, 404);
  active = true;
  shopId = "other-shop";
  assert.equal((await request(server.app, route, undefined, auth)).status, 404);
  assert.deepEqual(calls, ["product", "picture", "product", "product", "product"]);
});

test("a corrupt, oversized or non-image preview is omitted before it can be delivered", async () => {
  for (const res of [
    new Response("<html>Unavailable</html>", { headers: { "content-type": "image/jpeg" } }),
    new Response("error", { status: 503 }),
    new Response("x", { headers: { "content-type": "image/png", "content-length": "1000000000" } }),
    new Response(new Uint8Array(5_000_001), { headers: { "content-type": "image/png" } }),
  ]) await assert.rejects(readCatalogPhotoBytes(res));
});
