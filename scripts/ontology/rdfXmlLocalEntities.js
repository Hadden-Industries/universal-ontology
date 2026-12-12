import { SaxesParser } from "@rubensworks/saxes";

/** Active local entities with the native RDF/XML reader's literal value contract. */
export function readRdfXmlLocalEntities(doctype) {
  const declarations = new Map();
  const tokens =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!ENTITY\s+(%\s+)?([^\s<>"']+)\s+(["'])([\s\S]*?)\3\s*>|"[^"]*"|'[^']*'/gu;
  for (const [, parameter, name, , literal] of doctype.matchAll(tokens)) {
    if (!name || parameter || declarations.has(name) || /["']/u.test(literal))
      continue;
    const normalized = literal.replaceAll(
      /&#(?:[0-9]+|x[0-9a-fA-F]+);/gu,
      (reference) => {
        const parser = new SaxesParser({ fragment: true });
        let character = "";
        parser.on("text", (text) => {
          character += text;
        });
        parser.write(reference).close();
        return character;
      },
    );
    // Keep general references and markup escapes in the native value. This
    // preserves RDF XMLLiteral serialization and permits unrelated values
    // whose decoded spelling cannot be passed to the native DOCTYPE hook.
    const needsExpansion = /[&<>"']/u.test(normalized);
    declarations.set(name, {
      value: needsExpansion ? literal : normalized,
      needsExpansion,
    });
  }
  return declarations;
}

/** Give each XML inspection pass the same literal entities as RDF parsing. */
export function registerRdfXmlLocalEntities(parser) {
  const declarations = new Map();
  parser.on("doctype", (doctype) => {
    for (const [name, entity] of readRdfXmlLocalEntities(doctype)) {
      declarations.set(name, entity);
      Object.defineProperty(parser.ENTITIES, name, {
        value: entity.value,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
  });
  return declarations;
}
