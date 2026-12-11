/**
 * The rule registry: every rule deplens runs, in ID order.
 *
 * To add a rule, write it in its own file in this folder and list it here.
 *
 * Rule IDs are never reused, so ignores and links that name them can't come
 * to mean something else. Retired: DL003 typosquat, DL004 recent-release,
 * DL005 new-publisher, DL006 provenance-dropped (December 2026, when deplens
 * narrowed its focus to install scripts and where code comes from).
 */

import type { Rule } from "../types.ts";
import { ambiguousTarball } from "./ambiguous-tarball.ts";
import { hiddenInstallScript } from "./hidden-install-script.ts";
import { installScript } from "./install-script.ts";
import { manifestMismatch } from "./manifest-mismatch.ts";
import { unusualSource } from "./unusual-source.ts";

export const RULES: readonly Rule[] = [installScript, unusualSource, hiddenInstallScript, manifestMismatch, ambiguousTarball];

/** Looks up a rule by its ID, such as `DL001`. */
export function findRule(id: string): Rule | undefined {
  return RULES.find((rule) => rule.id === id);
}
