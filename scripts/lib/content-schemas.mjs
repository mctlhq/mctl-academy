/**
 * The JSON schemas of content/schemas, compiled once. The content lint and the
 * bundle builder both validate with these, so a record the lint would reject as
 * malformed cannot be quietly withheld by a direct build either.
 *
 * Schemas describe the shape of a record, not whether it may be shown: a
 * drifted source and a needs_review question are valid records.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// The schemas declare JSON Schema draft 2020-12, and course.schema.json's track
// rule uses minContains/maxContains, which draft-07 (ajv's default export)
// silently ignores under strict: false.
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const SCHEMAS = new URL("../../content/schemas/", import.meta.url);

/** @returns {Record<string, import("ajv").ValidateFunction>} */
export function compileContentSchemas() {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validators = /** @type {Record<string, import("ajv").ValidateFunction>} */ ({});
  for (const kind of ["course", "source", "question", "lesson", "coverage"]) {
    const path = fileURLToPath(new URL(`${kind}.schema.json`, SCHEMAS));
    validators[kind] = ajv.compile(JSON.parse(readFileSync(path, "utf8")));
  }
  return validators;
}

/** "path message" for every violation; empty when the record is valid. */
export function schemaProblems(validate, data) {
  if (validate(data)) return [];
  return validate.errors.map((e) => `${e.instancePath || "(root)"} ${e.message}`);
}
