import { getChicagoEnabled } from '../../utils/computerUse/gates.js'
import { isStoredComputerUseEnabledNow } from '../../utils/computerUse/preauthorizedConfig.js'
import { registerBundledSkill } from '../bundledSkills.js'
import { COMPUTER_USE_SKILL_PROMPT } from './computerUseContent.js'

/** Session setup supplies the CLI decision; live settings remain authoritative. */
export function registerComputerUseSkill(enabledForSession = false): void {
  registerBundledSkill({
    name: 'computer-use',
    description: 'Use this skill before Windows computer control: observe, act, batch, manage windows, wait, zoom and clipboard; recover from moved or covered windows.',
    whenToUse: 'Invoke before using computer-use tools for a Windows desktop task.',
    allowedTools: [],
    context: 'inline',
    isEnabled: () =>
      process.platform === 'win32' &&
      enabledForSession &&
      getChicagoEnabled() &&
      isStoredComputerUseEnabledNow(),
    async getPromptForCommand(args) {
      return [{
        type: 'text',
        text: args
          ? `${COMPUTER_USE_SKILL_PROMPT}\n\n## User task\n\n${args}`
          : COMPUTER_USE_SKILL_PROMPT,
      }]
    },
  })
}
