/**
 * Which model a request goes to.
 * @module route
 */

/** Whether a request header names a model. */
export const isRouted = header => header !== undefined && header.config.provider !== '' && header.config.model !== ''

export const routeName = ({ provider, model }) => `${provider}/${model}`

/**
 * The header of the next request, when the person has switched to another model since the last one.
 * @param {any} header - header of the latest request.
 * @param {{ provider: string, model: string } | undefined} selection - the model that is selected now.
 * @returns {any} the header; the same one without a switch.
 */
export function headerAfterSwitch(header, selection) {
  if (selection === undefined || routeName(selection) === routeName(header.config)) return header
  const { adapterDefaults, ...rest } = header
  const { maxTokens, reasoningEffort, ...config } = header.config
  return { ...rest, config: { ...config, ...(adapterDefaults?.maxTokens === true || maxTokens === undefined ? {} : { maxTokens }), ...selection } }
}
