// Where keyboard focus should land after a file row is staged / unstaged.
// The row itself leaves its section once the refresh lands, so the target is
// picked from the list as it looked *before* the mutation. DOM-free so it stays
// node-testable; the panel resolves the returned target to a `.file-row`.

export type StageScope = "staged" | "unstaged";

export interface StageSectionLike {
  scope: StageScope;
  files: readonly { path: string }[];
}

export interface StageFocusTarget {
  path: string;
  scope: StageScope;
}

/**
 * The row to focus after `path` (shown under `scope`) changes stage: the next
 * row of the same section, else the previous one, else null (focus the list's
 * entry point). A path appears at most once per scope, so path + scope names
 * exactly one row.
 */
export function focusAfterStage(
  sections: readonly StageSectionLike[],
  path: string,
  scope: StageScope,
): StageFocusTarget | null {
  for (const section of sections) {
    if (section.scope !== scope) continue;
    const index = section.files.findIndex((file) => file.path === path);
    if (index < 0) continue;
    const neighbour = section.files[index + 1] ?? section.files[index - 1];
    return neighbour ? { path: neighbour.path, scope: section.scope } : null;
  }
  return null;
}
