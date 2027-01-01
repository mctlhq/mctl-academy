/**
 * Write an authoring copy of a captured source, with its license files.
 *
 * Both capture-sources.yml and the replenish run upload these copies as
 * artifacts, and the retention terms require the license to travel with each
 * copy (SOURCES.md). So: refuse a record whose license list is not the reviewed
 * one, read every file before writing any, write under hidden temporary names
 * (the artifact upload skips hidden files) and rename only once all writes
 * succeeded, the page last. A failure never leaves a partial or unlicensed page.
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { licenseProblem } from "./content-model.mjs";

/**
 * @param {{ record: any, store: { get(key: string): Promise<string | null> }, dir: string }} args
 * @returns {Promise<string>} path of the staged page
 */
export async function stageSource({ record, store, dir }) {
  const { id } = record;
  const problem = licenseProblem(record);
  if (problem) throw new Error(`${id}: ${problem}`);

  const files = [];
  for (const notice of record.license ?? []) {
    const body = await store.get(notice.sha256);
    if (body === null) throw new Error(`${id}: ${notice.name} is absent from the store`);
    // ".txt" keeps a LICENSE.md out of the `captured/*.md` pages agents read.
    files.push([`${id}.${notice.name}.txt`, body]);
  }
  const text = await store.get(record.snapshot.key);
  if (text === null) throw new Error(`${id}: snapshot ${record.sha256} absent from the store`);
  files.push([`${id}.md`, text]);

  mkdirSync(dir, { recursive: true });
  for (const [name, body] of files) writeFileSync(join(dir, `.${name}`), body, "utf8");
  for (const [name] of files) renameSync(join(dir, `.${name}`), join(dir, name));
  return join(dir, `${id}.md`);
}
