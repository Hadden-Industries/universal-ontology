import { SaxesParser } from "@rubensworks/saxes";

/** Internal general entities with literal values supported by the RDF/XML reader. */
export function readRdfXmlLocalEntities(doctype) {
  const declarations = new Map();
  const tokens =
    /<!--[\s\S]*?-->|<!ENTITY\s+([^\s<>]+)\s+(["'])([^"']+)\2\s*>/gu;
  for (const [, name, , literal] of doctype.matchAll(tokens)) {
    if (!name || declarations.has(name)) continue;
    if (literal.includes("<"))
      throw new Error("Local RDF/XML entities require literal text.");
    // Let XML's text parser check and decode character references. No
    // external or recursively defined entity is resolved by this fragment.
    const parser = new SaxesParser({ fragment: true });
    let value = "";
    parser.on("text", (text) => {
      value += text;
    });
    parser.write(literal).close();
    if (!value || /["']/u.test(value))
      throw new Error(
        "Local RDF/XML entity cannot be represented by the native reader.",
      );
    declarations.set(name, value);
  }
  return declarations;
}

/** Give each XML inspection pass the same literal entities as RDF parsing. */
export function registerRdfXmlLocalEntities(parser) {
  parser.on("doctype", (doctype) => {
    for (const [name, value] of readRdfXmlLocalEntities(doctype))
      Object.defineProperty(parser.ENTITIES, name, {
        value,
        writable: true,
        configurable: true,
        enumerable: true,
      });
  });
}
