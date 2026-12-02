import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ShoppingAgent } from "../src/agent/engine.js";
import { OpenAIReasoner, configuredReasoningMode, detailedPlanningTool, type ReasoningMode, type Step } from "../src/agent/provider.js";
import { TurnStore } from "../src/agent/state.js";
import { openTrialClient } from "../src/budget/trial-client.js";
import { add, answer, call, fixtureShop, search } from "./agent-fixture.js";
import { costPerResponseNanoUsd, meteredResponses, trialLedger } from "./budget-fixture.js";

type RequestBody = {
  reasoning: { effort: string };
  tools?: { name: string }[];
  input: { type?: string; role?: string; content?: string; name?: string; call_id?: string }[];
};
const escalate = detailedPlanningTool.name;
const textOutput = (text: string) => [{ type: "message", status: "completed", role: "assistant",
  content: [{ type: "output_text", text, annotations: [] }] }];
function setup(t: TestContext, mode: ReasoningMode, respond: (body: RequestBody) => Step) {
  const ledger = trialLedger(t);
  const bodies: RequestBody[] = [];
  const { client } = openTrialClient("offline", ledger, meteredResponses(async (_url, init) => {
    const body: RequestBody = JSON.parse(String(init?.body));
    bodies.push(body);
    const step = respond(body);
    return Response.json({ id: "r-" + bodies.length, object: "response", status: "completed",
      output: step.calls.length ? step.replay : textOutput(step.text) });
  }));
  const provider = new OpenAIReasoner(client, "gpt-6.2-sol", mode);
  const store = new TurnStore(":memory:");
  t.after(() => { store.close(); ledger.close(); });
  return { agent: new ShoppingAgent(provider, store), provider, bodies, ledger };
}

test("auto escalates once for a compound request while a simultaneous greeting uses just one medium request", async t => {
  const f = setup(t, configuredReasoningMode(), body => {
    if (body.input.some(m => m.role === "user" && m.content === "Salut")) return answer("Salut !");
    if (body.input.some(m => m.type === "function_call_output")) return answer("Voici la comparaison.");
    return call(escalate, {});
  });
  const [complex, simple] = await Promise.all([
    f.agent.run("whatsapp/a", "1", "Compare les conditions, les délais et les alternatives.", undefined),
    f.agent.run("web/b", "1", "Salut", undefined),
  ]);
  assert.equal(complex.message, "Voici la comparaison.");
  assert.equal(simple.message, "Salut !");
  assert.deepEqual(f.bodies.map(b => b.reasoning.effort).sort(), ["high", "medium", "medium"]);
  for (const b of f.bodies) assert.equal(b.tools?.some(x => x.name === escalate), b.reasoning.effort === "medium");
  const deep = f.bodies.find(b => b.reasoning.effort === "high")!;
  assert.deepEqual(deep.input.slice(-2).map(m => m.call_id), ["call-" + escalate, "call-" + escalate]);
  assert.equal(f.ledger.status().committedNanoUsd, 3 * costPerResponseNanoUsd);
  await f.agent.run("whatsapp/a", "2", "Salut", undefined);
  assert.equal(f.bodies.at(-1)?.reasoning.effort, "medium");
});

test("an actual checkout review or tool error promotes subsequent planning without a classifier call", async t => {
  const shop = fixtureShop();
  shop.gateway.checkoutStatus = async () => ({
    status: "storefront_checkout_required", reason: "delivery_slot_required", cart: shop.snapshot(), orderPlaced: false, checkoutUrl: null,
  });
  const f = setup(t, "auto", body => {
    if (body.input.some(item => item.type === "function_call_output")) return answer("Quel créneau préfères-tu ?");
    if (body.input.at(-1)?.content === "Commande") return call("checkout_status", {});
    return call("set_delivery_slot", { slotId: "non-listé" });
  });
  await f.agent.run("a", "checkout", "Commande", shop.gateway);
  await f.agent.run("a", "error", "Change ma livraison", shop.gateway);
  assert.deepEqual(f.bodies.map(b => b.reasoning.effort), ["medium", "high", "medium", "high"]);
  assert.deepEqual(shop.writes, []);
});

test("promotion after a committed write preserves receipts and replay protection", async t => {
  const steps = [search(), add("pain-1"), answer('{"authorized":true,"clarification":""}'), call(escalate, {}), add("pain-1")];
  const f = setup(t, "auto", () => { const step = steps.shift(); assert.ok(step); return step; });
  const shop = fixtureShop();
  const run = () => f.agent.run("whatsapp/a", "wamid.one", "Ajoute deux pains tranchés et compare les possibilités de livraison.", shop.gateway);
  const reply = await run();
  assert.equal(reply.refreshBasket, true);
  assert.match(reply.message, /déjà été traitée/);
  assert.deepEqual(await run(), reply);
  assert.deepEqual(shop.writes, ["add:pain-1:2:tranche"]);
  assert.deepEqual(f.bodies.map(b => b.reasoning.effort), ["medium", "medium", "medium", "medium", "high"]);
});

test("write guards and compaction use task-specific levels in auto and respect a fixed mode", async t => {
  for (const mode of ["auto", "low", "max"] as const) {
    const f = setup(t, mode, body => {
      const payload = body.input.at(-1)?.content || "";
      if (payload.includes("exchanges")) return answer(JSON.stringify({ activeGoals: [], constraints: [], closedItems: [], openQuestions: [] }));
      if (payload.includes("place_invoice_order"))
        return answer(JSON.stringify({authorized:false,clarification:"Quel créneau ?",orderAuthority:"none",chosenOfferedSlotId:null,requiredDeliveryDate:null}));
      return answer(JSON.stringify({authorized:false,clarification:"Souhaites-tu modifier le panier ?"}));
    });
    const input = { text: "D’accord", memory: { dialogue: [], shown: [], proposals: [], digest: null, hasUncompactedHistory: false },
      evidence: [], effect: {} };
    await f.provider.authorize({ ...input, action: "add_cart_item" });
    await f.provider.authorize({ ...input, action: "place_invoice_order" });
    await f.provider.authorize({ ...input, action: "add_cart_item" }, true);
    await f.provider.compact(null, [{ref:"a".repeat(64),user:"bonjour",assistant:"Salut"}]);
    await f.provider.next([{role:"user",content:"Bonjour"}], [], true);
    assert.deepEqual(f.bodies.map(b => b.reasoning.effort), mode === "auto"
      ? ["medium", "high", "high", "medium", "high"] : [mode, mode, mode, mode, mode]);
    assert.equal(f.provider.adaptive, mode === "auto");
  }
  assert.throws(() => configuredReasoningMode("unsupported"));
});
