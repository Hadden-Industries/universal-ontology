import { SaxesParser } from "@rubensworks/saxes";

const predefined = new Map([
  ["&amp;", "&"],
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&quot;", '"'],
  ["&apos;", "'"],
]);

function characterReference(reference) {
  const parser = new SaxesParser({ fragment: true });
  let value = "";
  parser.on("text", (text) => {
    value += text;
  });
  parser.write(reference).close();
  return value;
}

/** Use namespace events to distinguish entity replacement in attributes and text. */
export function createRdfXmlSaxParser({
  opentagstart,
  opentag,
  ...events
} = {}) {
  const parser = new SaxesParser({ xmlns: true });
  let readingAttributes = false;
  for (const [event, callback] of Object.entries(events))
    parser.on(event, callback);
  parser.on("opentagstart", (tag) => {
    readingAttributes = true;
    opentagstart?.(tag);
  });
  parser.on("opentag", (tag) => {
    readingAttributes = false;
    opentag?.(tag);
  });
  const tokens =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!ENTITY\s+(%\s+)?([^\s<>"']+)\s+(["'])([\s\S]*?)\3\s*>|"[^"]*"|'[^']*'/gu;
  parser.on("doctype", (doctype) => {
    for (const [, parameter, name, , literal] of doctype.matchAll(tokens)) {
      if (!name || parameter || Object.hasOwn(parser.ENTITIES, name)) continue;
      let requiresExpansion = literal.includes("<");
      const value = literal.replaceAll(/&(?:[^&;]*;)?/gu, (reference) => {
        if (predefined.has(reference)) return predefined.get(reference);
        if (/^&#(?:[0-9]+|x[0-9a-fA-F]+);$/u.test(reference)) {
          const character = characterReference(reference);
          // In an entity declaration a numeric ampersand or less-than can
          // introduce a reference or markup when the replacement is read.
          if (character === "&" || character === "<") requiresExpansion = true;
          return character;
        }
        requiresExpansion = true;
        return reference;
      });
      Object.defineProperty(parser.ENTITIES, name, {
        get() {
          if (requiresExpansion)
            throw new Error(
              "RDF/XML uses a local XML entity requiring additional expansion.",
            );
          return readingAttributes ? value.replace(/[\t\n\r]/gu, " ") : value;
        },
      });
    }
  });
  return parser;
}
