# Zélo Atlas

Zélo Atlas lets a grocery customer shop in French by text or voice. A customer can ask what is in the catalogue, refer back to a suggestion, change a basket and choose a delivery slot in the same conversation. Atlas runs on the web and WhatsApp and connects to the same SwissData shop as the storefront.

**Samuel Tepoorten · EPFL industrial master's project at Zélo SA, Switzerland**

## Try it in two minutes

With Node.js 22.14 or later installed, run these commands from the cloned repository.

```sh
npm ci
npm run demo
```

Open **[the guided demo](http://127.0.0.1:3043/demo/)**. Ask for two breads, interrupt with a translation question, then ask for *« deux du deuxième, tranchés »*. Watch the basket fill with two sliced rye loaves for **CHF 9.00**. The five scripted messages exercise the actual agent loop against an in-memory shop. The demo runs locally without credentials or API charges.

<details>
<summary>See the finished conversation and basket</summary>

![The French demo conversation and the basket containing two sliced rye loaves](docs/atlas-demo.png)

</details>

## From the first assistant to Atlas

The original assistant already placed orders over WhatsApp and the web. The challenge for Atlas was letting a customer combine actions, change direction and refer to something several turns later. Both implementations are available for comparison. [Original repository and full commit history](https://github.com/tepoorte/zelo_ai_legacy)

| | Original assistant | Atlas |
| --- | --- | --- |
| Understanding a request | Ollama, a trained intent classifier and extractors for individual shopping actions | The OpenAI Responses API selects typed tools across a conversation. A separate authorization step checks a proposed write against the customer's request. |
| Remembering a choice | The chat-memory helper kept a short window in process. | SQLite stores exchanges, product proposals and operation receipts. Older exchanges can be compacted and retrieved when the customer refers back to them. |
| Following a shopping request | Dedicated flows handled basket edits, meal suggestions and checkout. | A single turn can change quantities, show an intermediate basket, check delivery windows and show the final basket in the requested order. |
| Voice and presentation | French shopping conversations on the web and WhatsApp | Editable web dictation, WhatsApp voice-note replies and catalogue photos. The voice reply is rendered from the outcome of the same shopping operation. |

## How a request becomes an order

> « Enlève un pain, ajoute trois légumes de ton choix, propose-moi un créneau pour vendredi matin et montre-moi le panier final. »

Atlas reads the customer's basket and catalogue, resolves the products, applies the authorized changes, then retrieves matching delivery slots and the updated basket. At this point the customer has asked for delivery options. A follow-up such as *« Parfait, commande pour le premier créneau »* can authorize checkout against the offered slot and reviewed basket.

| Code | Responsibility |
| --- | --- |
| [Agent loop](src/agent/engine.ts) and [OpenAI provider](src/agent/provider.ts) | Plan the next step, validate tool arguments, check authorization and continue from actual tool results. |
| [Conversation store](src/agent/state.ts) and [recovery](src/agent/recovery.ts) | Track proposals, receipts and pending operations. A repeated webhook can reuse a recorded result without making a second purchase. |
| [Commerce adapter](src/commerce/index.ts) | Resolve live catalogue references, verify the customer's basket and available slots, place supported invoice orders and check the shop's receipt. |
| [Channels](src/channels/) and [voice](src/voice/) | Connect web sessions and WhatsApp customers to the shared agent, present product photos and deliver text or spoken replies. |

Native checkout and order cancellation require a compatible SwissData backend and an authenticated customer. Card payments and unsupported checkout flows continue in the storefront. Each channel keeps its own customer session.

## Run the checks or connect a shop

Install **FFmpeg** on your path for the audio tests. The test suite uses fixtures for OpenAI, Meta and SwissData.

```sh
npm run check
npm test
npm run build
```

For the full web interface, copy `.env.example` to `.env`, run `npm run dev` and open [localhost:3042](http://localhost:3042/). Live conversations need a funded provider budget ledger and a compatible OpenAI configuration. Live commerce needs a SwissData shop, and WhatsApp additionally needs Meta, SMTP and customer-session configuration. The bundled shop policy and test data are examples. [Configuration template](.env.example) · [Shop policy](config/shop-policy.json)
