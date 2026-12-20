/**
 * Handwritten Typert Host contribution, registered automatically by the
 * Harness Typert loader through the package's `./typert` export.
 * @module
 */

import { PACKAGE, requestDescriptor, requestSchema, watchDescriptor, watchSchema } from './src/remote.js'

function namedSchema(name, schema) {
  return { name, create: () => schema }
}

export const TYPERT = {
  package: PACKAGE,
  face: 'host',
  schemas: [
    namedSchema('CurationRequest', requestSchema),
    namedSchema('SessionId', watchSchema),
  ],
  model: { services: [], events: [], objects: [] },
  invocations: [requestDescriptor, watchDescriptor],
}

export default TYPERT
