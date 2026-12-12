import { parseDocument } from "htmlparser2";
import { is, selectAll } from "css-select";
import { getAttributeValue, removeElement, textContent } from "domutils";
import type { AnyNode, Document, Element } from "domhandler";

/** Small HTML reading helpers over htmlparser2, css-select and domutils. */
export type { Document, Element };
export const parseHtml = (html: string): Document => parseDocument(html);
export const select = (selector: string, root: AnyNode | AnyNode[]): Element[] => selectAll(selector, root);
/** The concatenated text of every node (each node's text, in order). */
export const text = (nodes: AnyNode | AnyNode[]): string => (Array.isArray(nodes) ? nodes : [nodes]).map((node) => textContent(node)).join("");
export const attribute = (element: Element, name: string): string | undefined => getAttributeValue(element, name);
export function remove(selector: string, root: Document): void {
  for (const element of selectAll(selector, root)) removeElement(element);
}
export function closest(element: Element, selector: string): Element | null {
  for (let node: Element | null = element; node; node = node.parent?.type === "tag" ? node.parent as Element : null) if (is(node, selector)) return node;
  return null;
}
/**
 * A page's readable text: its `main`, else `article`, else body text. A page without a `<body>` tag counts everything outside its
 * head, as a browser would put it in the body.
 */
export function readableText(document: Document): string {
  for (const selector of ["main", "article"]) {
    const found = text(select(selector, document));
    if (found) return found;
  }
  const tag = (node: AnyNode, names: string[]) => node.type === "tag" && names.includes((node as Element).name);
  const nodes = document.children.flatMap((node) => tag(node, ["html"]) ? (node as Element).children : [node]);
  const body = select("body", document);
  // Like a browser, content after a top-level `</body>` still belongs to the body.
  const index = nodes.findIndex((node) => tag(node, ["body"]));
  if (body.length) return text(body) + (index >= 0 ? text(nodes.slice(index + 1)) : "");
  return text(nodes.filter((node) => !tag(node, ["head", "title", "meta", "link", "base"])));
}
