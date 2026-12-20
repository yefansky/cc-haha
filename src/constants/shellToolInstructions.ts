/**
 * Guardrails shared by the Bash and PowerShell tool prompts.
 *
 * The schemas already reject cross-tool fields. This text makes the same
 * boundary explicit to models that copy a file-tool shape into a shell call,
 * and clarifies the newline requirement for heredocs/here-strings.
 */
export const SHELL_TOOL_INPUT_INSTRUCTION = `Shell tool input contract:
- This is a command-oriented tool. The top-level input must use the \`command\` field; unknown top-level fields are rejected before execution.
- Do not copy file-tool fields such as \`file_path\`, \`content\`, \`old_string\`, or \`new_string\` into this call. Put paths and content inside the command, and use \`file_changes\` only for write-tracking metadata when needed.
- For heredocs and here-strings, preserve literal line breaks: keep the opener at the end of its line, put the body on following lines, and put the closing delimiter alone on its own line. Never flatten the body onto the opener line.`
