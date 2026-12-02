import assert from "node:assert/strict";
import test from "node:test";
import { formatWhatsAppText as format } from "../src/channels/whatsapp-format.js";

test("formats the chef's menu and shopping basket as WhatsApp text", () => {
  assert.equal(format("## Mon panier\n| Article | Quantité | Prix |\n|---|:---:|---:|\n| **Pain** | 1 | 5,50 CHF |"),
    "*Mon panier*\n• *Pain* · Quantité 1 · Prix 5,50 CHF");
  assert.equal(format("Jour | Au menu\n---|---\n**Lundi** | Rösti"), "• *Lundi* · Rösti");
  assert.equal(format("Prix | poids\n1 | 2"), "Prix | poids\n1 | 2");
});

test("preserves literal code, URLs, functional references and native WhatsApp emphasis", () => {
  const message = "*Pain*\n1. `**code**`\nhttps://example.ch/a__b__c\n```\n**a**\n```";
  assert.equal(format(message), message);
  assert.equal(format("Voir [la boutique](https://example.ch)"), "Voir la boutique (https://example.ch)");
});
