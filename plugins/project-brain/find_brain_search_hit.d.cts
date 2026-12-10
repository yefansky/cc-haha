declare const api: {
  find_brain_search_hit_list(input: unknown): { hit_list: Array<{ target_path: string }>; message: string }
}
export = api
