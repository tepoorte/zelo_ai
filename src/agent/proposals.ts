import { quote } from "../commerce/catalog.js";
import { CommerceError, type ProductSummary } from "../commerce/types.js";

export interface ProposalDraft {
  lines: { productId: string; quantity: number; optionIds: string[] }[];
}

export interface ProposalLine {
  productId: string;
  name: string;
  quantity: number;
  optionIds: string[];
  optionNames: string[];
  unitPriceCents: number | null;
  itemsTotalCents: number | null;
}

export interface Proposal {
  lines: ProposalLine[];
  goodsTotalCents: number | null;
  maxGoodsCents: number | null;
  requestedConstraints: string[];
}

const chf = (cents: number) =>
  (cents / 100).toFixed(2).replace(".", ",") + " CHF";
const printable = (value: string) =>
  value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

function pricedLine(
  line: ProposalDraft["lines"][number],
  products: ReadonlyMap<string, ProductSummary>,
): ProposalLine {
  const product = products.get(line.productId);
  if (!product || product.productId !== line.productId) {
    throw new CommerceError(
      "unknown_product",
      "Consultez le catalogue pour identifier chaque produit proposé.",
    );
  }
  if (
    !Number.isSafeInteger(line.quantity) ||
    line.quantity < 1 ||
    line.quantity > 99
  ) {
    throw new CommerceError(
      "invalid_quantity",
      "La quantité d’une ligne doit être comprise entre 1 et 99 unités de vente.",
    );
  }
  const quotation = quote(product, line.quantity, line.optionIds);
  const byId = new Map(
    product.options.map((option) => [option.optionId, option.name]),
  );
  const fixed = product.priceBasis === "piece";
  return {
    productId: product.productId,
    name: printable(product.name),
    quantity: line.quantity,
    optionIds: quotation.optionIds,
    optionNames: quotation.optionIds.map((id) => printable(byId.get(id)!)),
    unitPriceCents: fixed ? quotation.unitPriceCents : null,
    itemsTotalCents: fixed ? quotation.itemsTotalCents : null,
  };
}

function subtotal(lines: ProposalLine[]): number | null {
  let total = 0;
  for (const line of lines) {
    if (
      line.itemsTotalCents === null ||
      line.itemsTotalCents < 0 ||
      !Number.isSafeInteger(total + line.itemsTotalCents)
    )
      return null;
    total += line.itemsTotalCents;
  }
  return total;
}

function render(proposals: Proposal[], requests: string[]): string {
  const sections = proposals.map((proposal, i) => {
    const total =
      proposal.goodsTotalCents === null
        ? "total à confirmer"
        : chf(proposal.goodsTotalCents) + " de produits";
    const lines = proposal.lines.map((line) => {
      const variant = line.optionNames.length
        ? " (" + line.optionNames.join(", ") + ")"
        : "";
      const amount =
        line.itemsTotalCents === null
          ? "prix final à confirmer"
          : chf(line.itemsTotalCents);
      return (
        "• " + line.quantity + " × " + line.name + variant + " — " + amount
      );
    });
    return ["Proposition " + (i + 1) + " · " + total, ...lines].join("\n");
  });
  if (proposals.length === 2) {
    const [a, b] = proposals.map((proposal) => proposal.goodsTotalCents);
    if (a !== null && b !== null)
      sections.push(
        a === b
          ? "Les deux propositions ont le même prix."
          : "La proposition " +
              (a < b ? "1" : "2") +
              " coûte " +
              chf(Math.abs(a - b)) +
              " de moins.",
      );
  }
  sections.push("Prix du catalogue, hors livraison.");
  if (requests.length)
    sections.push(
      "Critères demandés à vérifier sur les fiches produit : " +
        requests.map((value) => "« " + value + " »").join(", ") +
        ".",
    );
  return sections.join("\n\n");
}

/** Read-only catalogue snapshots. Requote and authorize actual items when modifying the basket. */
export function buildProposals(
  catalog: ReadonlyMap<string, ProductSummary>,
  drafts: readonly ProposalDraft[],
  maxGoodsCents: number | null,
  requestedConstraints: readonly string[],
): { proposals: Proposal[]; message: string } {
  if (
    !drafts.length ||
    drafts.length > 4 ||
    requestedConstraints.length > 8 ||
    requestedConstraints.some(
      (s) => typeof s !== "string" || s.length > 160 || !printable(s),
    )
  ) {
    throw new CommerceError(
      "invalid_proposal",
      "Préparez une à quatre propositions avec des critères concis.",
    );
  }
  if (
    maxGoodsCents !== null &&
    (!Number.isSafeInteger(maxGoodsCents) || maxGoodsCents < 0)
  ) {
    throw new CommerceError(
      "invalid_constraints",
      "Le plafond des produits doit être exprimé en centimes de CHF.",
    );
  }
  const requests = [...new Set(requestedConstraints.map(printable))];
  const proposals = drafts.map((draft) => {
    if (!draft.lines.length || draft.lines.length > 12) {
      throw new CommerceError(
        "invalid_proposal",
        "Une proposition doit contenir entre une et douze lignes.",
      );
    }
    const lines = draft.lines.map((line) => pricedLine(line, catalog));
    const references = lines.map((line) =>
      JSON.stringify([line.productId, line.optionIds]),
    );
    if (new Set(references).size !== lines.length) {
      throw new CommerceError(
        "duplicate_line",
        "Regroupez les unités d’une même variante sur une seule ligne.",
      );
    }
    const goodsTotalCents = subtotal(lines);
    if (maxGoodsCents !== null && goodsTotalCents === null) {
      throw new CommerceError(
        "unknown_proposal_price",
        "Le total des produits doit être connu pour vérifier le plafond.",
      );
    }
    if (
      goodsTotalCents !== null &&
      maxGoodsCents !== null &&
      goodsTotalCents > maxGoodsCents
    ) {
      throw new CommerceError(
        "proposal_over_budget",
        "Le total de " +
          chf(goodsTotalCents) +
          " dépasse le plafond de " +
          chf(maxGoodsCents) +
          ".",
      );
    }
    return {
      lines,
      goodsTotalCents,
      maxGoodsCents,
      requestedConstraints: [...requests],
    };
  });
  return { proposals, message: render(proposals, requests) };
}
