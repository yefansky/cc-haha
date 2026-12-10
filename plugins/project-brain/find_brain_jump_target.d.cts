declare const api: { find_jump_target(input: unknown): { target_path: string | null; message: string }; resolve_author_for_workspace(root: string): string | null }
export = api
