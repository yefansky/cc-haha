/** Shared model-facing contract for every strict tool input object. */
export const TOOL_INPUT_CONTRACT_INSTRUCTION =
  'Tool-call contract: match each tool\'s input schema exactly. Unknown top-level fields are rejected before execution; never copy fields between tools. If a tool returns InputValidationError, do not repeat unchanged arguments—correct them against that tool\'s schema first.'
