import { createHash } from "node:crypto";

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** Source graph identity used by both the document worker and its verifier. */
export function identifyCapturedOntologyDocument({
  bytes,
  documentIRI,
  format,
  parsingMode,
}) {
  const sourceSha256 = sha256(bytes);
  const snapshotId = `urn:uo:snapshot:${sha256(
    JSON.stringify([documentIRI, format, parsingMode, sourceSha256]),
  )}`;
  return { sourceSha256, snapshotId };
}
