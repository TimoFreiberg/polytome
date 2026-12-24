export type DiffFilePathInput = {
  status: string;
  path: string;
  old_path?: string | null;
};

export function displayDiffFilePath(file: DiffFilePathInput): string {
  if (
    (file.status === "renamed" || file.status === "copied") &&
    file.old_path &&
    file.old_path !== file.path
  ) {
    return `${file.old_path} → ${file.path}`;
  }
  return file.path;
}

export function splitDiffFilePath(path: string): { dir: string; name: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: path };
  return { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) };
}

export function splitDiffDisplayPath(
  file: DiffFilePathInput,
): { dir: string; name: string; full: string } {
  const full = displayDiffFilePath(file);
  const isRenamedOrCopied =
    (file.status === "renamed" || file.status === "copied") &&
    Boolean(file.old_path) &&
    file.old_path !== file.path;
  if (isRenamedOrCopied) {
    const { dir: newDir, name: newName } = splitDiffFilePath(file.path);
    return {
      dir: `${file.old_path} → ${newDir}`,
      name: newName,
      full,
    };
  }
  const { dir, name } = splitDiffFilePath(file.path);
  return { dir, name, full };
}
